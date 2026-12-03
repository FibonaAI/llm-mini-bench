import { thinkingLabel } from './data-picker.js';
import { isUnpricedOnlyCostGap, observationSampleAnomalies } from './assessment-chart-metric.js';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

const MAD_TO_SIGMA = 1 / 0.67448975;
const CI_95_Z = 1.96;

// Default 1-round equivalent noise priors used only when the history pool lacks multi-round data.
const DEFAULT_SCORE_S1 = 7.0;
const DEFAULT_COST_S1 = 0.09;
const DEFAULT_DURATION_S1 = 0.12;

// Significance (z) + practical-magnitude dual thresholds for baseline/history checks.
const SCORE_Z_MEDIUM = 2.5;
const SCORE_Z_HIGH = 4.0;
const SCORE_Z_FALLBACK = 2.0;
const SCORE_MIN_DROP = 5.0;
const SCORE_LARGE_DROP = 12.0;
const SCORE_SEVERE_DROP = 15.0;

const COST_MIN_ABS_DIFF = 0.005;
const COST_Z_MEDIUM = 2.5;
const COST_Z_HIGH = 4.0;
const COST_MIN_RATIO = 0.22;
const COST_HIGH_Z_MIN_RATIO = 0.3;
const COST_SEVERE_RATIO = 0.6;

const DURATION_MIN_ABS_DIFF = 15;
const DURATION_Z_MEDIUM = 3.0;
const DURATION_Z_HIGH = 5.0;
const DURATION_MIN_RATIO = 0.6;
const DURATION_SEVERE_RATIO = 1.2;

// Multi-config consistent drift (Stouffer combined z) thresholds.
const DRIFT_MIN_COUNT = 2;
const DRIFT_MIN_RATIO = 0.75;
const DRIFT_Z_MEDIUM = 2.5;
const DRIFT_Z_HIGH = 4.0;
const SCORE_DRIFT_MIN_MEAN_DROP = 2.5;
const SCORE_DRIFT_MAX_GAIN = 1.0;
const COST_DRIFT_MIN_MEAN_RATIO = 0.21;
const COST_DRIFT_MAX_DROP_RATIO = -0.05;

// Cross-channel / within-channel clustering & pairwise thresholds.
const SCORE_CLUSTER_GAP = 8;
const SCORE_CLUSTER_MEAN_DIFF = 10;
const SCORE_CLUSTER_R2_DIFF = 12;
const SCORE_CLUSTER_MIN_R2 = 0.55;
const SCORE_PAIRWISE_DIFF = 12;
const SCORE_PAIRWISE_Z = 2.2;

const COST_CLUSTER_BOUNDARY_RATIO = 1.35;
const COST_CLUSTER_RATIO = 1.4;
const COST_CLUSTER_R2_RATIO = 1.5;
const COST_PAIRWISE_RATIO = 1.5;
const COST_PAIRWISE_Z = 2.5;

const sampleUncertaintyCache = new WeakMap();

function rawOf(record) {
  return record?.original && typeof record.original === 'object' ? record.original : record;
}

function recordTimestamp(record) {
  const raw = rawOf(record);
  const value = record?.created_at ?? raw?.created_at;
  const parsed = typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function totalElapsedSeconds(raw) {
  return finite(raw?.elapsed_seconds) && raw.elapsed_seconds >= 0 ? raw.elapsed_seconds : null;
}

function isEligibleForAnalysis(record) {
  if (!record) return false;
  const raw = rawOf(record);
  if (typeof raw?.status === 'string' && raw.status !== 'completed') return false;
  if (!record.exclusionReason) return true;
  // Keep completed observations that were only excluded on the selected chart axis (e.g. unpriced
  // cost or incomplete usage); structural exclusions always clear record.score to null.
  const hasAxisGapEvidence = Boolean(record.usageLowerBound) || Boolean(raw?.usage_accounting) || isUnpricedOnlyCostGap(raw, 'cost');
  return finite(record.score) && record.score >= 0 && record.score <= 100 && hasAxisGapEvidence;
}

/**
 * Compute per-task stratified standard errors for a multi-round observation, cached by raw object
 * identity so UI redraws (color mode, theme, routes-changed) never rescan raw.tasks.
 */
function extractSampleUncertainty(raw, rounds) {
  if (!raw || typeof raw !== 'object' || !Number.isInteger(rounds) || rounds < 2) {
    return { scoreSe: null, costRelSe: null, durationRelSe: null, hasTaskSampleAnomaly: false };
  }
  const cached = sampleUncertaintyCache.get(raw);
  if (cached && cached.rounds === rounds) return cached.result;

  const tasks = Array.isArray(raw.tasks) ? raw.tasks : null;
  if (!tasks || !tasks.length) {
    const empty = { scoreSe: null, costRelSe: null, durationRelSe: null, hasTaskSampleAnomaly: false };
    sampleUncertaintyCache.set(raw, { rounds, result: empty });
    return empty;
  }

  const taskCount = tasks.length;
  let scoreValid = true;
  let costValid = true;
  let durValid = true;
  let scoreVarSum = 0;
  let costMeanSum = 0;
  let costVarSum = 0;
  let durMeanSum = 0;
  let durVarSum = 0;
  let hasTaskSampleAnomaly = false;

  for (const task of tasks) {
    const samples = Array.isArray(task?.samples) ? task.samples : null;
    if (!samples || samples.length !== rounds) {
      scoreValid = false;
      costValid = false;
      durValid = false;
      break;
    }
    const scVals = [];
    const cVals = [];
    const dVals = [];
    for (const sample of samples) {
      if (
        (sample?.status && sample.status !== 'completed') ||
        (typeof sample?.ended_after_submission === 'string' && sample.ended_after_submission.trim().length > 0) ||
        sample?.outcome === 'no_submission'
      ) {
        hasTaskSampleAnomaly = true;
      }
      const scRaw = sample?.status === 'timeout' && sample?.content_score === null ? 0 : sample?.content_score;
      if (finite(scRaw) && scRaw >= 0 && scRaw <= 1) scVals.push(scRaw * 100);
      else scoreValid = false;

      if (finite(sample?.estimated_cost_usd) && sample.estimated_cost_usd >= 0) cVals.push(sample.estimated_cost_usd);
      else costValid = false;

      if (finite(sample?.elapsed_seconds) && sample.elapsed_seconds >= 0) dVals.push(sample.elapsed_seconds);
      else durValid = false;
    }
    if (scoreValid) {
      const m = scVals.reduce((s, v) => s + v, 0) / rounds;
      scoreVarSum += scVals.reduce((s, v) => s + (v - m) * (v - m), 0) / (rounds - 1);
    }
    if (costValid) {
      const m = cVals.reduce((s, v) => s + v, 0) / rounds;
      costMeanSum += m;
      costVarSum += cVals.reduce((s, v) => s + (v - m) * (v - m), 0) / (rounds - 1);
    }
    if (durValid) {
      const m = dVals.reduce((s, v) => s + v, 0) / rounds;
      durMeanSum += m;
      durVarSum += dVals.reduce((s, v) => s + (v - m) * (v - m), 0) / (rounds - 1);
    }
  }

  const scoreSe = scoreValid ? Math.sqrt(scoreVarSum / (taskCount * taskCount * rounds)) : null;
  const costRelSe = costValid && costMeanSum > 0 ? Math.sqrt(costVarSum / rounds) / costMeanSum : null;
  const durationRelSe = durValid && durMeanSum > 0 ? Math.sqrt(durVarSum / rounds) / durMeanSum : null;

  const result = { scoreSe, costRelSe, durationRelSe, hasTaskSampleAnomaly };
  sampleUncertaintyCache.set(raw, { rounds, result });
  return result;
}

function extractMetrics(record) {
  const raw = rawOf(record);
  const rounds = Number.isInteger(raw?.rounds) && raw.rounds > 0 ? raw.rounds : null;
  const accounting = raw?.usage_accounting;
  let score = null;
  if (finite(record?.score) && record.score >= 0 && record.score <= 100) {
    score = record.score;
  } else if (finite(raw?.score) && raw.score >= 0 && raw.score <= 1) {
    score = raw.score * 100;
  }
  const cost = rounds !== null && finite(raw?.estimated_cost_usd) && raw.estimated_cost_usd >= 0 ? raw.estimated_cost_usd / rounds : null;
  const costLowerBound =
    cost === null &&
    rounds !== null &&
    !isUnpricedOnlyCostGap(raw, 'cost') &&
    finite(accounting?.estimated_cost_usd_lower_bound) &&
    accounting.estimated_cost_usd_lower_bound > 0
      ? accounting.estimated_cost_usd_lower_bound / rounds
      : null;
  const elapsed = totalElapsedSeconds(raw);
  const duration = rounds !== null && elapsed !== null ? elapsed / rounds : null;
  const recordedSampleAnom = record?.sampleAnomalies && typeof record.sampleAnomalies === 'object' ? record.sampleAnomalies : null;
  const recordedAnom = record?.anomalies && typeof record.anomalies === 'object' ? record.anomalies : null;
  const fallbackAnom = !recordedSampleAnom && !recordedAnom ? observationSampleAnomalies(raw) : null;
  const hasAnomFlag = key => Boolean(recordedSampleAnom?.[key] || recordedAnom?.[key] || fallbackAnom?.[key]);
  const hasSplitEnded = obj => Boolean(obj && ('endedAfterTimeout' in obj || 'endedAfterNonModel' in obj));
  const hasTimeout = hasAnomFlag('timedOut') || hasAnomFlag('endedAfterTimeout');
  const hasEndedAfterNonModel =
    hasAnomFlag('endedAfterNonModel') ||
    Boolean(
      (recordedSampleAnom && !hasSplitEnded(recordedSampleAnom) && recordedSampleAnom.endedAfterSubmission) ||
      (recordedAnom && !hasSplitEnded(recordedAnom) && recordedAnom.endedAfterSubmission)
    );
  const hasNoSubmission = hasAnomFlag('noSubmission');
  const uncertainty = extractSampleUncertainty(raw, rounds);
  const hasSampleAnomaly = hasTimeout || hasEndedAfterNonModel || hasNoSubmission || uncertainty.hasTaskSampleAnomaly;
  return {
    rounds: rounds ?? 1,
    score,
    cost,
    costLowerBound,
    effectiveCost: cost !== null ? cost : costLowerBound,
    costIsLowerBound: cost === null && costLowerBound !== null,
    duration,
    scoreSe: uncertainty.scoreSe,
    costRelSe: uncertainty.costRelSe,
    durationRelSe: uncertainty.durationRelSe,
    hasTimeout,
    hasNoSubmission,
    hasSampleAnomaly
  };
}

function isDistinctAccount(record) {
  const accountId = String(record?.accountId ?? '');
  if (!accountId || accountId === 'unknown-account' || accountId.startsWith('gateway-binding:')) return false;
  const raw = rawOf(record);
  const ref = record?.accountDisplayId ?? raw?.account_ref ?? '';
  return typeof ref === 'string' && ref.trim().length > 0 && ref !== '未记录' && ref !== '实际账号未记录';
}

function canonicalModelIdentity(model, modelDisplayName) {
  const display = typeof modelDisplayName === 'string' ? modelDisplayName.trim() : '';
  const raw = typeof model === 'string' ? model.trim() : '';
  const candidate =
    display && !display.includes('/') ? display : raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1).trim() || raw : raw || display;
  return candidate
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function recordBankVersion(record) {
  const raw = rawOf(record);
  const value = record?.bank_version ?? raw?.bank_version;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function recordProtocol(record) {
  const raw = rawOf(record);
  const value = record?.assessment_protocol_sha256 ?? raw?.assessment_protocol_sha256;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function baselineSourceKey(record) {
  const raw = rawOf(record);
  const runId = record?.run_id ?? raw?.run_id ?? raw?.source_run_id;
  const targetId = record?.target_id ?? raw?.target_id ?? raw?.source_target_id;
  return typeof runId === 'string' && runId && typeof targetId === 'string' && targetId ? `${runId}\u0000${targetId}` : '';
}

function findComparableBaselines(entry, baselineEntries) {
  const bankVersion = entry.bankVersion;
  const ownSourceKey = entry.sourceKey;
  return baselineEntries
    .filter(candidate => {
      if (candidate.id === entry.id) return false;
      if (bankVersion && candidate.bankVersion && candidate.bankVersion !== bankVersion) return false;
      if (candidate.identity.modelKey !== entry.identity.modelKey) return false;
      if (entry.protocol && candidate.protocol && candidate.protocol !== entry.protocol) return false;
      if (ownSourceKey && candidate.sourceKey && ownSourceKey === candidate.sourceKey) return false;
      return true;
    })
    .sort((a, b) => recordTimestamp(b.record) - recordTimestamp(a.record) || String(b.id ?? '').localeCompare(String(a.id ?? '')));
}

function findEarlierHistory(entry, poolEntries) {
  const entryTs = recordTimestamp(entry.record);
  if (!Number.isFinite(entryTs) || !entry.protocol) return [];
  const bankVersion = entry.bankVersion;
  const ownSourceKey = entry.sourceKey;
  const matched = poolEntries
    .filter(candidate => {
      if (candidate.id === entry.id || candidate.source === 'baseline') return false;
      if (candidate.metrics.hasSampleAnomaly) return false;
      if (candidate.protocol !== entry.protocol) return false;
      if (bankVersion && candidate.bankVersion && candidate.bankVersion !== bankVersion) return false;
      if (candidate.identity.entityKey !== entry.identity.entityKey) return false;
      if (candidate.identity.modelKey !== entry.identity.modelKey) return false;
      if (ownSourceKey && candidate.sourceKey && ownSourceKey === candidate.sourceKey) return false;
      const candTs = recordTimestamp(candidate.record);
      return Number.isFinite(candTs) && candTs < entryTs;
    })
    .sort((a, b) => recordTimestamp(b.record) - recordTimestamp(a.record) || String(b.id ?? '').localeCompare(String(a.id ?? '')));
  const seen = new Set();
  const unique = [];
  for (const candidate of matched) {
    const key = candidate.sourceKey || candidate.id;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

function recordIdentity(record) {
  const raw = rawOf(record);
  const providerKey = String(record?.providerId ?? (raw?.provider_id ? `provider:${raw.provider_id}` : `record:${record?.id ?? ''}`));
  const providerLabel = String(record?.providerName ?? raw?.provider_id ?? '未记录渠道');
  const accountKey = String(record?.accountId ?? (raw?.account_ref ? `account:${raw.account_ref}` : 'unknown-account'));
  const distinctAccount = isDistinctAccount(record);
  const accountRaw = distinctAccount ? String(record?.accountDisplayId ?? raw?.account_ref ?? '').trim() : '';
  const model = String(record?.model ?? raw?.model ?? '').trim();
  const modelDisplayName = String(record?.modelDisplayName ?? raw?.model_display_name ?? model).trim() || model;
  const canonicalModel = canonicalModelIdentity(model, modelDisplayName);
  const think = String(record?.think ?? raw?.thinking ?? 'default').trim() || 'default';
  const modelKey = `${canonicalModel || model}::${think}`;
  const modelLabel = `${modelDisplayName} · ${thinkingLabel(think)}`;
  return {
    providerKey,
    providerLabel,
    accountKey,
    distinctAccount,
    accountRaw,
    entityKey: `${providerKey}::${accountKey}`,
    model,
    canonicalModel,
    modelDisplayName,
    think,
    modelKey,
    modelLabel
  };
}

function median(sortedValues) {
  if (!sortedValues.length) return NaN;
  const mid = Math.floor(sortedValues.length / 2);
  return sortedValues.length % 2 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

function mean(values) {
  if (!values.length) return NaN;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function madSigma(values) {
  if (values.length < 2) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const med = median(sorted);
  const absDevs = sorted.map(v => Math.abs(v - med)).sort((a, b) => a - b);
  return median(absDevs) * MAD_TO_SIGMA;
}

function scoreVarianceScale(score) {
  const p = clamp(score / 100, 0, 1);
  return Math.max(0.35, 2 * Math.sqrt(p * (1 - p)));
}

/**
 * Learn adaptive bank-wide error ranges from the full history pool:
 * 1) Stratified within-run SE across all clean multi-round runs (median, outlier-resistant)
 * 2) Cross-run repeat MAD across repeated runs of the same entity+model (bounded calibration)
 */
function buildErrorModel(poolEntries) {
  // Deduplicate promoted run + baseline sharing the same run_id/target_id so they are not double-counted.
  const seenSource = new Set();
  const uniqueEntries = [];
  for (const entry of poolEntries) {
    const key = entry.sourceKey || entry.id;
    if (seenSource.has(key)) continue;
    seenSource.add(key);
    uniqueEntries.push(entry);
  }

  const scoreS1Samples = [];
  const costS1Samples = [];
  const durS1Samples = [];
  let multiRoundCount = 0;

  for (const entry of uniqueEntries) {
    const m = entry.metrics;
    if (m.hasSampleAnomaly || m.rounds < 2) continue;
    if (m.scoreSe !== null || m.costRelSe !== null || m.durationRelSe !== null) multiRoundCount++;
    const rootR = Math.sqrt(m.rounds);
    if (m.scoreSe !== null && finite(m.score) && m.score >= 10 && m.score <= 95) {
      scoreS1Samples.push((m.scoreSe * rootR) / scoreVarianceScale(m.score));
    }
    if (m.costRelSe !== null && finite(m.cost) && m.cost > 0) {
      costS1Samples.push(m.costRelSe * rootR);
    }
    if (m.durationRelSe !== null && finite(m.duration) && m.duration > 0) {
      durS1Samples.push(m.durationRelSe * rootR);
    }
  }

  scoreS1Samples.sort((a, b) => a - b);
  costS1Samples.sort((a, b) => a - b);
  durS1Samples.sort((a, b) => a - b);

  const withinScoreS1 = scoreS1Samples.length >= 3 ? clamp(median(scoreS1Samples), 3.0, 11.0) : DEFAULT_SCORE_S1;
  const withinCostS1 = costS1Samples.length >= 3 ? clamp(median(costS1Samples), 0.04, 0.2) : DEFAULT_COST_S1;
  const withinDurS1 = durS1Samples.length >= 3 ? clamp(median(durS1Samples), 0.06, 0.3) : DEFAULT_DURATION_S1;

  // Cross-run repeat pairs of the exact same entity+model+protocol (clean runs only) capture day-to-day drift.
  const byEntityModel = new Map();
  for (const entry of uniqueEntries) {
    if (entry.metrics.hasSampleAnomaly || !entry.protocol) continue;
    const key = `${entry.bankVersion}::${entry.identity.entityKey}::${entry.identity.modelKey}::${entry.protocol}`;
    let list = byEntityModel.get(key);
    if (!list) {
      list = [];
      byEntityModel.set(key, list);
    }
    list.push(entry);
  }

  const repeatScoreS1 = [];
  const repeatCostS1 = [];
  const repeatDurS1 = [];
  let repeatPairCount = 0;

  for (const list of byEntityModel.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => recordTimestamp(a.record) - recordTimestamp(b.record));
    for (let i = 0; i < list.length - 1; i++) {
      const a = list[i].metrics;
      const b = list[i + 1].metrics;
      const rEff = 2 / (1 / a.rounds + 1 / b.rounds);
      const scaleFactor = Math.sqrt(rEff / 2);
      repeatPairCount++;
      if (finite(a.score) && finite(b.score)) {
        const avg = (a.score + b.score) / 2;
        if (avg >= 5 && avg <= 98) {
          repeatScoreS1.push((Math.abs(b.score - a.score) * scaleFactor) / scoreVarianceScale(avg));
        }
      }
      if (finite(a.cost) && finite(b.cost) && a.cost > 0 && b.cost > 0) {
        repeatCostS1.push(Math.abs(Math.log(b.cost / a.cost)) * scaleFactor);
      }
      if (finite(a.duration) && finite(b.duration) && a.duration > 0 && b.duration > 0) {
        repeatDurS1.push(Math.abs(Math.log(b.duration / a.duration)) * scaleFactor);
      }
    }
  }

  repeatScoreS1.sort((a, b) => a - b);
  repeatCostS1.sort((a, b) => a - b);
  repeatDurS1.sort((a, b) => a - b);

  const scoreS1 =
    repeatScoreS1.length >= 4 ? clamp(median(repeatScoreS1) * MAD_TO_SIGMA, withinScoreS1, withinScoreS1 * 1.35) : withinScoreS1;
  const costS1 = repeatCostS1.length >= 4 ? clamp(median(repeatCostS1) * MAD_TO_SIGMA, withinCostS1, withinCostS1 * 1.4) : withinCostS1;
  const durationS1 = repeatDurS1.length >= 4 ? clamp(median(repeatDurS1) * MAD_TO_SIGMA, withinDurS1, withinDurS1 * 2.2) : withinDurS1;

  return {
    multiRoundCount,
    repeatPairCount,
    scoreS1,
    costS1,
    durationS1,
    scoreBand3Round: Number(((CI_95_Z * scoreS1 * Math.SQRT2) / Math.sqrt(3)).toFixed(1)),
    costBand3RoundPct: Math.round((Math.exp((CI_95_Z * costS1 * Math.SQRT2) / Math.sqrt(3)) - 1) * 100),
    durationBand3RoundPct: Math.round((Math.exp((CI_95_Z * durationS1 * Math.SQRT2) / Math.sqrt(3)) - 1) * 100)
  };
}

function scoreSeForReference(entry, errorModel) {
  const m = entry.metrics;
  const prior = (errorModel.scoreS1 * scoreVarianceScale(m.score)) / Math.sqrt(m.rounds);
  if (m.scoreSe === null) return prior;
  const eb = Math.sqrt((m.rounds * m.scoreSe * m.scoreSe + prior * prior) / (m.rounds + 1));
  return Math.max(eb, 0.55 * prior);
}

function costRelSeForReference(entry, errorModel) {
  const m = entry.metrics;
  const prior = errorModel.costS1 / Math.sqrt(m.rounds);
  if (m.costRelSe === null) return prior;
  const eb = Math.sqrt((m.rounds * m.costRelSe * m.costRelSe + prior * prior) / (m.rounds + 1));
  return Math.max(eb, 0.65 * prior);
}

function durRelSeForReference(entry, errorModel) {
  const m = entry.metrics;
  const prior = errorModel.durationS1 / Math.sqrt(m.rounds);
  if (m.durationRelSe === null) return prior;
  const eb = Math.sqrt((m.rounds * m.durationRelSe * m.durationRelSe + prior * prior) / (m.rounds + 1));
  return Math.max(eb, 0.7 * prior);
}

function scoreSeDiff(candEntry, refProfile, errorModel) {
  const refSe = refProfile.scoreSe;
  const candRaw = scoreSeForReference(candEntry, errorModel);
  // Under H0 (no degradation), cap candidate SE by the reference's expected variance so timeouts or
  // erratic failure on the candidate cannot inflate the denominator and mask real degradation.
  const capMultiplier = candEntry.metrics.hasSampleAnomaly ? 1.25 : 1.35;
  const expectedCandSe = refProfile.singleScoreSe * Math.sqrt(refProfile.rounds / candEntry.metrics.rounds);
  const candSe = Math.min(candRaw, expectedCandSe * capMultiplier);
  return Math.sqrt(refSe * refSe + candSe * candSe);
}

function costLogSeDiff(candEntry, refProfile, errorModel) {
  const refSe = refProfile.costRelSe;
  const candRaw = costRelSeForReference(candEntry, errorModel);
  const expectedCandSe = refProfile.singleCostRelSe * Math.sqrt(refProfile.rounds / candEntry.metrics.rounds);
  const candSe = Math.min(candRaw, expectedCandSe * 1.35);
  return Math.sqrt(refSe * refSe + candSe * candSe);
}

function durLogSeDiff(candEntry, refProfile, errorModel) {
  const refSe = refProfile.durRelSe;
  const candSe = durRelSeForReference(candEntry, errorModel);
  return Math.sqrt(refSe * refSe + candSe * candSe);
}

function buildSingleRefProfile(refEntry, refKind, refContext, errorModel) {
  const sSe = scoreSeForReference(refEntry, errorModel);
  const cSe = costRelSeForReference(refEntry, errorModel);
  const dSe = durRelSeForReference(refEntry, errorModel);
  return {
    refKind,
    refContext,
    rounds: refEntry.metrics.rounds,
    score: refEntry.metrics.score,
    scoreSe: sSe,
    singleScoreSe: sSe,
    cost: finite(refEntry.metrics.cost) && refEntry.metrics.cost > 0 ? refEntry.metrics.cost : null,
    costRelSe: cSe,
    singleCostRelSe: cSe,
    duration: finite(refEntry.metrics.duration) && refEntry.metrics.duration > 0 ? refEntry.metrics.duration : null,
    durRelSe: dSe,
    referenceIds: [refEntry.id]
  };
}

function buildHistoryRefProfile(histEntries, errorModel) {
  if (histEntries.length === 1) {
    return buildSingleRefProfile(histEntries[0], 'history', '历史', errorModel);
  }
  const n = histEntries.length;
  const rootN = Math.sqrt(n);
  const roundsSorted = histEntries.map(e => e.metrics.rounds).sort((a, b) => a - b);
  const repRounds = Math.max(1, Math.round(median(roundsSorted)));

  const scores = histEntries
    .map(e => e.metrics.score)
    .filter(finite)
    .sort((a, b) => a - b);
  const refScore = median(scores);
  const singleScoreSes = histEntries.map(e => scoreSeForReference(e, errorModel)).sort((a, b) => a - b);
  const singleScoreSe = median(singleScoreSes);
  const histScoreDisp = madSigma(scores);
  const scoreSe = Math.max(singleScoreSe / rootN, finite(histScoreDisp) ? histScoreDisp / rootN : 0);

  const costEntries = histEntries.filter(e => finite(e.metrics.cost) && e.metrics.cost > 0);
  let refCost = null;
  let singleCostRelSe = errorModel.costS1 / Math.sqrt(repRounds);
  let costRelSe = singleCostRelSe;
  if (costEntries.length) {
    const costs = costEntries.map(e => e.metrics.cost).sort((a, b) => a - b);
    refCost = median(costs);
    const singleC = costEntries.map(e => costRelSeForReference(e, errorModel)).sort((a, b) => a - b);
    singleCostRelSe = median(singleC);
    const histCostDisp = costEntries.length >= 2 ? madSigma(costs.map(c => Math.log(c))) : NaN;
    costRelSe = Math.max(
      singleCostRelSe / Math.sqrt(costEntries.length),
      finite(histCostDisp) ? histCostDisp / Math.sqrt(costEntries.length) : 0
    );
  }

  const durEntries = histEntries.filter(e => finite(e.metrics.duration) && e.metrics.duration > 0);
  let refDur = null;
  let durRelSe = errorModel.durationS1 / Math.sqrt(repRounds);
  if (durEntries.length) {
    const durs = durEntries.map(e => e.metrics.duration).sort((a, b) => a - b);
    refDur = median(durs);
    const singleD = durEntries.map(e => durRelSeForReference(e, errorModel)).sort((a, b) => a - b);
    const singleDurRelSe = median(singleD);
    const histDurDisp = durEntries.length >= 2 ? madSigma(durs.map(d => Math.log(d))) : NaN;
    durRelSe = Math.max(
      singleDurRelSe / Math.sqrt(durEntries.length),
      finite(histDurDisp) ? histDurDisp / Math.sqrt(durEntries.length) : 0
    );
  }

  return {
    refKind: 'history',
    refContext: `历史 ${n} 次`,
    rounds: repRounds,
    score: refScore,
    scoreSe,
    singleScoreSe,
    cost: refCost,
    costRelSe,
    singleCostRelSe,
    duration: refDur,
    durRelSe,
    referenceIds: histEntries.map(e => e.id)
  };
}

/**
 * Exact 1D optimal 2-means bipartition (minimizing within-cluster SSE).
 * Deterministic and O(n log n); returns null when fewer than 3 points or zero variance.
 */
export function partition1D(items, getValue) {
  if (!Array.isArray(items) || items.length < 3) return null;
  const sorted = items
    .map(item => ({ item, value: getValue(item) }))
    .filter(entry => finite(entry.value))
    .sort((a, b) => a.value - b.value);
  const n = sorted.length;
  if (n < 3) return null;

  const prefixSum = new Array(n + 1).fill(0);
  const prefixSq = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    const v = sorted[i].value;
    prefixSum[i + 1] = prefixSum[i] + v;
    prefixSq[i + 1] = prefixSq[i] + v * v;
  }

  const totalSum = prefixSum[n];
  const totalSq = prefixSq[n];
  const sst = totalSq - (totalSum * totalSum) / n;
  if (!(sst > 1e-12)) return null;

  let bestK = -1;
  let bestSse = Infinity;
  let bestGap = -Infinity;

  for (let k = 1; k < n; k++) {
    const leftSum = prefixSum[k];
    const leftSq = prefixSq[k];
    const leftSse = Math.max(0, leftSq - (leftSum * leftSum) / k);

    const rightCount = n - k;
    const rightSum = totalSum - leftSum;
    const rightSq = totalSq - leftSq;
    const rightSse = Math.max(0, rightSq - (rightSum * rightSum) / rightCount);

    const sse = leftSse + rightSse;
    const gap = sorted[k].value - sorted[k - 1].value;
    if (sse < bestSse - 1e-12 || (Math.abs(sse - bestSse) <= 1e-12 && gap > bestGap)) {
      bestSse = sse;
      bestK = k;
      bestGap = gap;
    }
  }

  if (bestK <= 0) return null;
  const low = sorted.slice(0, bestK).map(s => s.item);
  const high = sorted.slice(bestK).map(s => s.item);
  const lowMean = prefixSum[bestK] / bestK;
  const highMean = (totalSum - prefixSum[bestK]) / (n - bestK);
  const r2 = Math.max(0, Math.min(1, 1 - bestSse / sst));
  return { low, high, lowMean, highMean, gap: bestGap, r2 };
}

function pickRepresentativePerKey(entries, keyFn) {
  const best = new Map();
  for (const entry of entries) {
    const key = keyFn(entry);
    const existing = best.get(key);
    if (!existing) {
      best.set(key, entry);
      continue;
    }
    if (recordTimestamp(entry.record) > recordTimestamp(existing.record)) {
      best.set(key, entry);
    }
  }
  return [...best.values()];
}

function detectScoreOutliers(entries, errorModel) {
  const valid = entries.filter(entry => finite(entry.metrics.score));
  if (valid.length < 2) return null;
  if (valid.length === 2) {
    const [low, high] = [...valid].sort((a, b) => a.metrics.score - b.metrics.score);
    const diff = high.metrics.score - low.metrics.score;
    const lowEntry = low.entry || (low.record ? low : null);
    const highEntry = high.entry || (high.record ? high : null);
    const minDiff =
      errorModel && lowEntry && highEntry
        ? Math.max(
            SCORE_PAIRWISE_DIFF,
            SCORE_PAIRWISE_Z * scoreSeDiff(lowEntry, buildSingleRefProfile(highEntry, 'peer', '', errorModel), errorModel)
          )
        : SCORE_PAIRWISE_DIFF;
    if (diff < minDiff) return null;
    return {
      isPairwise: true,
      outliers: [low],
      reference: [high],
      outlierMean: low.metrics.score,
      referenceMean: high.metrics.score,
      diff,
      r2: 1
    };
  }

  const split = partition1D(valid, entry => entry.metrics.score);
  if (!split) return null;
  const meanDiff = split.highMean - split.lowMean;
  const separated =
    (split.gap >= SCORE_CLUSTER_GAP && meanDiff >= SCORE_CLUSTER_MEAN_DIFF) ||
    (meanDiff >= SCORE_CLUSTER_R2_DIFF && split.r2 >= SCORE_CLUSTER_MIN_R2);
  if (!separated) return null;

  const minorityLow = split.low.length < split.high.length;
  const starkTie = split.low.length === split.high.length && meanDiff >= 20;
  if (!minorityLow && !starkTie) return null;

  return {
    isPairwise: false,
    outliers: split.low,
    reference: split.high,
    outlierMean: split.lowMean,
    referenceMean: split.highMean,
    diff: meanDiff,
    r2: split.r2
  };
}

function detectCostOutliers(entries, errorModel) {
  const valid = entries.filter(entry => finite(entry.metrics.effectiveCost) && entry.metrics.effectiveCost > 0);
  if (valid.length < 2) return null;
  if (valid.length === 2) {
    const [low, high] = [...valid].sort((a, b) => a.metrics.effectiveCost - b.metrics.effectiveCost);
    if (low.metrics.costIsLowerBound) return null;
    const ratio = high.metrics.effectiveCost / low.metrics.effectiveCost;
    const diff = high.metrics.effectiveCost - low.metrics.effectiveCost;
    const lowEntry = low.entry || (low.record ? low : null);
    const highEntry = high.entry || (high.record ? high : null);
    const minLogRatio =
      errorModel && lowEntry && highEntry
        ? Math.max(
            Math.log(COST_PAIRWISE_RATIO),
            COST_PAIRWISE_Z * costLogSeDiff(highEntry, buildSingleRefProfile(lowEntry, 'peer', '', errorModel), errorModel)
          )
        : Math.log(COST_PAIRWISE_RATIO);
    if (Math.log(ratio) < minLogRatio || diff < COST_MIN_ABS_DIFF) return null;
    return {
      isPairwise: true,
      outliers: [high],
      reference: [low],
      outlierMedian: high.metrics.effectiveCost,
      referenceMedian: low.metrics.effectiveCost,
      ratio,
      r2: 1
    };
  }

  const split = partition1D(valid, entry => Math.log(entry.metrics.effectiveCost));
  if (!split) return null;
  if (split.low.some(entry => entry.metrics.costIsLowerBound)) return null;
  const lowVals = split.low.map(e => e.metrics.effectiveCost).sort((a, b) => a - b);
  const highVals = split.high.map(e => e.metrics.effectiveCost).sort((a, b) => a - b);
  const lowMed = median(lowVals);
  const highMed = median(highVals);
  const ratio = lowMed > 0 ? highMed / lowMed : 0;
  const boundaryRatio = lowVals[lowVals.length - 1] > 0 ? highVals[0] / lowVals[lowVals.length - 1] : 0;
  const absDiff = highVals[0] - lowMed;

  if (absDiff < COST_MIN_ABS_DIFF) return null;
  const separated =
    (boundaryRatio >= COST_CLUSTER_BOUNDARY_RATIO && ratio >= COST_CLUSTER_RATIO) ||
    (ratio >= COST_CLUSTER_R2_RATIO && split.r2 >= SCORE_CLUSTER_MIN_R2);
  if (!separated) return null;

  const minorityHigh = split.high.length < split.low.length;
  const starkTie = split.high.length === split.low.length && ratio >= 2.0;
  if (!minorityHigh && !starkTie) return null;

  return {
    isPairwise: false,
    outliers: split.high,
    reference: split.low,
    outlierMedian: highMed,
    referenceMedian: lowMed,
    ratio,
    r2: split.r2
  };
}

function formatScore(value) {
  const num = Math.abs(value) < 0.05 ? 0 : Number(value);
  return num.toFixed(1);
}

function formatUsd(value) {
  if (!finite(value)) return '—';
  if (value === 0) return '$0';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

function formatDuration(seconds) {
  if (!finite(seconds)) return '—';
  if (seconds < 60) return `${Number(seconds.toFixed(seconds < 10 ? 1 : 0))}s`;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  if (mins < 60) return rem ? `${mins}m${rem}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins ? `${hours}h${remMins}m` : `${hours}h`;
}

function formatPct(ratio) {
  return `${Math.round(ratio * 100)}%`;
}

function formatZ(z) {
  const num = Math.abs(z) < 0.05 ? 0 : Number(z);
  return `${num >= 0 ? '+' : ''}${num.toFixed(1)}σ`;
}

function formatBandPct(seLog) {
  return `±${Math.round((Math.exp(CI_95_Z * seLog) - 1) * 100)}%`;
}

function sampleAnomalyHint(entry) {
  const parts = [];
  if (entry.metrics.hasTimeout) parts.push('含超时样本');
  if (entry.metrics.hasNoSubmission) parts.push('含未提交样本');
  return parts.join('、');
}

function summarizeModels(items, maxShown = 3) {
  const labels = items.map(item => item.detailLabel);
  if (labels.length <= maxShown) return labels.join('；');
  return `${labels.slice(0, maxShown).join('；')} 等 ${labels.length} 项`;
}

function buildItem({
  id,
  entry,
  metric,
  severity,
  magnitude,
  method,
  valueText,
  refText,
  refContext,
  deltaText,
  detailLabel,
  recordIds,
  referenceIds,
  modelKey = undefined,
  modelLabel = undefined,
  modelName = undefined,
  thinkLabel = undefined,
  searchText = ''
}) {
  const uniqueRecordIds = [...new Set((recordIds || [entry.id]).filter(Boolean))];
  const uniqueRefIds = [...new Set((referenceIds || []).filter(Boolean))];
  return {
    id,
    method,
    modelKey: modelKey ?? entry.identity.modelKey,
    modelLabel: modelLabel ?? entry.identity.modelLabel,
    modelName: modelName ?? entry.identity.modelDisplayName,
    thinkLabel: thinkLabel ?? thinkingLabel(entry.identity.think),
    metric,
    severity,
    magnitude,
    valueText,
    refText,
    refContext,
    deltaText,
    detailLabel,
    ...(searchText ? { searchText } : {}),
    recordIds: uniqueRecordIds,
    referenceIds: uniqueRefIds,
    primaryRecordId: uniqueRecordIds[0] || entry.id
  };
}

function summarizeProviderRefs(refBuckets, refEntries) {
  const labels = [...new Set(refBuckets.map(bucket => bucket.providerLabel).filter(Boolean))];
  if (!labels.length) return refEntries.length > 1 ? `对照渠道（${refEntries.length} 项）` : '对照渠道';
  if (labels.length === 1) {
    return refEntries.length > 1 ? `${labels[0]}（${refEntries.length} 项）` : labels[0];
  }
  const joined = labels.length <= 2 ? labels.join('、') : `${labels.slice(0, 2).join('、')} 等 ${labels.length} 渠道`;
  return refEntries.length > labels.length ? `${joined}（${refEntries.length} 项）` : joined;
}

function closestEntryByValue(entries, target, getter) {
  let best = entries[0];
  let bestDiff = Infinity;
  for (const entry of entries) {
    const value = getter(entry);
    if (!finite(value)) continue;
    const diff = Math.abs(value - target);
    if (diff < bestDiff - 1e-12 || (Math.abs(diff - bestDiff) <= 1e-12 && recordTimestamp(entry.record) > recordTimestamp(best.record))) {
      best = entry;
      bestDiff = diff;
    }
  }
  return best;
}

function wrapRecord(record) {
  return {
    record,
    id: record.id,
    source: record.source,
    bankVersion: recordBankVersion(record),
    protocol: recordProtocol(record),
    sourceKey: baselineSourceKey(record),
    identity: recordIdentity(record),
    metrics: extractMetrics(record)
  };
}

/**
 * Automatic anomaly analysis across channels and accounts using:
 * 1) Bank-wide error range learned from full multi-round & repeat history (stratified SE + repeat MAD)
 * 2) Baseline & earlier-history comparisons with dual significance (z) + practical-magnitude thresholds
 * 3) Deterministic 1D clustering & pairwise channel/account comparison
 *
 * Pure function with no DOM dependencies.
 */
export function analyzeAnomalies(records, { baselinePool = null, historyPool = null } = {}) {
  if (!Array.isArray(records) || !records.length) {
    return { findings: [], groups: [], comparableGroups: 0, baselinePairs: 0, historyPairs: 0, errorModel: null };
  }

  const rawPool =
    Array.isArray(historyPool) && historyPool.length
      ? historyPool
      : Array.isArray(baselinePool) && baselinePool.length
        ? baselinePool
        : records;

  const wrapped = records
    .filter(isEligibleForAnalysis)
    .map(wrapRecord)
    .filter(entry => entry.identity.model && finite(entry.metrics.score));

  if (!wrapped.length) {
    return { findings: [], groups: [], comparableGroups: 0, baselinePairs: 0, historyPairs: 0, errorModel: null };
  }

  const poolEntries = rawPool
    .filter(isEligibleForAnalysis)
    .map(wrapRecord)
    .filter(entry => entry.identity.model && finite(entry.metrics.score));

  const targetBankVersions = new Set(wrapped.map(entry => entry.bankVersion).filter(Boolean));
  const errorPool = targetBankVersions.size
    ? poolEntries.filter(entry => !entry.bankVersion || targetBankVersions.has(entry.bankVersion))
    : poolEntries;
  const errorModel = buildErrorModel(errorPool);

  const providerDistinctAccounts = new Map();
  for (const entry of wrapped) {
    if (!entry.identity.distinctAccount || !entry.identity.accountRaw) continue;
    let set = providerDistinctAccounts.get(entry.identity.providerKey);
    if (!set) {
      set = new Set();
      providerDistinctAccounts.set(entry.identity.providerKey, set);
    }
    set.add(entry.identity.accountRaw);
  }

  const findings = [];
  let baselinePairs = 0;
  let historyPairs = 0;
  let comparableGroups = 0;

  // --- 1. Baseline & earlier-history comparison with adaptive error ranges ---
  const baselineEntries = poolEntries.filter(entry => entry.source === 'baseline');
  const runReps = pickRepresentativePerKey(
    wrapped.filter(entry => entry.source !== 'baseline'),
    entry => `${entry.identity.entityKey}::${entry.identity.modelKey}`
  );
  const referenceHits = new Map(); // `${refKind}::${entityKey}::${metric}` -> hit[]
  const entityRefPairs = new Map(); // `${refKind}::${entityKey}` -> pair[]

  const pushReferenceHit = (refKind, entityKey, metric, hit) => {
    const key = `${refKind}::${entityKey}::${metric}`;
    let list = referenceHits.get(key);
    if (!list) {
      list = [];
      referenceHits.set(key, list);
    }
    list.push(hit);
  };

  for (const entry of runReps) {
    let refProfile = null;
    const baseMatches = findComparableBaselines(entry, baselineEntries);
    if (baseMatches.length) {
      refProfile = buildSingleRefProfile(baseMatches[0], 'baseline', '基线', errorModel);
      baselinePairs++;
    } else {
      const earlier = findEarlierHistory(entry, poolEntries);
      if (earlier.length) {
        refProfile = buildHistoryRefProfile(earlier, errorModel);
        historyPairs++;
      }
    }
    if (!refProfile || !finite(refProfile.score)) continue;

    const refKind = refProfile.refKind;
    const refLabel = refProfile.refContext;
    const pushHit = (metric, hit) => pushReferenceHit(refKind, entry.identity.entityKey, metric, hit);

    const scoreDelta = entry.metrics.score - refProfile.score;
    const seScore = scoreSeDiff(entry, refProfile, errorModel);
    const zScore = seScore > 0 ? scoreDelta / seScore : 0;

    let costRatio = null;
    let costDiff = null;
    let seLogCost = null;
    let zCost = null;
    const costVal = entry.metrics.effectiveCost;
    const costBound = entry.metrics.costIsLowerBound;
    if (finite(costVal) && costVal > 0 && finite(refProfile.cost) && refProfile.cost > 0) {
      costDiff = costVal - refProfile.cost;
      costRatio = costDiff / refProfile.cost;
      seLogCost = costLogSeDiff(entry, refProfile, errorModel);
      zCost = seLogCost > 0 ? Math.log(costVal / refProfile.cost) / seLogCost : 0;
    }

    const pairBucketKey = `${refKind}::${entry.identity.entityKey}`;
    let entityPairList = entityRefPairs.get(pairBucketKey);
    if (!entityPairList) {
      entityPairList = [];
      entityRefPairs.set(pairBucketKey, entityPairList);
    }
    entityPairList.push({
      entry,
      refProfile,
      scoreDelta,
      seScore,
      zScore,
      costVal,
      costBase: refProfile.cost,
      costDiff,
      costRatio,
      costBound,
      seLogCost,
      zCost
    });

    if ((zScore <= -SCORE_Z_MEDIUM && scoreDelta <= -SCORE_MIN_DROP) || (zScore <= -SCORE_Z_FALLBACK && scoreDelta <= -SCORE_LARGE_DROP)) {
      const severity = zScore <= -SCORE_Z_HIGH || scoreDelta <= -SCORE_SEVERE_DROP ? 'high' : 'medium';
      const scoreBand = CI_95_Z * seScore;
      const anomHint = sampleAnomalyHint(entry);
      const anomSuffix = anomHint ? `，${anomHint}` : '';
      const detailLabel = `${entry.identity.modelLabel}（${formatScore(entry.metrics.score)} vs ${refLabel} ${formatScore(refProfile.score)}，${formatScore(scoreDelta)} 分，误差带 ±${formatScore(scoreBand)} 分，${formatZ(zScore)}${anomSuffix}）`;
      pushHit('score', {
        entry,
        refKind,
        severity,
        magnitude: Math.abs(scoreDelta) + Math.abs(zScore) * 2,
        detailLabel,
        item: buildItem({
          id: `${refKind}:${entry.identity.entityKey}::score::${entry.identity.modelKey}`,
          entry,
          metric: 'score',
          severity,
          magnitude: Math.abs(scoreDelta) + Math.abs(zScore) * 2,
          method: refKind,
          valueText: formatScore(entry.metrics.score),
          refText: formatScore(refProfile.score),
          refContext: refLabel,
          deltaText: `${formatScore(scoreDelta)} 分`,
          detailLabel,
          recordIds: [entry.id],
          referenceIds: refProfile.referenceIds
        })
      });
    }

    if (costRatio !== null && costDiff !== null && zCost !== null && seLogCost !== null) {
      if (costRatio >= COST_MIN_RATIO && costDiff >= COST_MIN_ABS_DIFF && zCost >= COST_Z_MEDIUM) {
        const severity = (zCost >= COST_Z_HIGH && costRatio >= COST_HIGH_Z_MIN_RATIO) || costRatio >= COST_SEVERE_RATIO ? 'high' : 'medium';
        const prefix = costBound ? '≥' : '';
        const valueText = `${prefix}${formatUsd(costVal)}`;
        const deltaText = `${prefix}+${formatPct(costRatio)}`;
        const boundNote = costBound ? '，用量不完整' : '';
        const detailLabel = `${entry.identity.modelLabel}（${valueText} vs ${refLabel} ${formatUsd(refProfile.cost)}，${deltaText}，误差带 ${formatBandPct(seLogCost)}，${formatZ(zCost)}${boundNote}）`;
        pushHit('cost', {
          entry,
          refKind,
          severity,
          magnitude: costRatio * 100 + zCost * 5,
          detailLabel,
          item: buildItem({
            id: `${refKind}:${entry.identity.entityKey}::cost::${entry.identity.modelKey}`,
            entry,
            metric: 'cost',
            severity,
            magnitude: costRatio * 100 + zCost * 5,
            method: refKind,
            valueText,
            refText: formatUsd(refProfile.cost),
            refContext: costBound ? `${refLabel}（用量下限）` : refLabel,
            deltaText,
            detailLabel,
            recordIds: [entry.id],
            referenceIds: refProfile.referenceIds
          })
        });
      }
    }

    if (finite(entry.metrics.duration) && finite(refProfile.duration) && refProfile.duration > 0) {
      const durDiff = entry.metrics.duration - refProfile.duration;
      const durRatio = durDiff / refProfile.duration;
      const seLogDur = durLogSeDiff(entry, refProfile, errorModel);
      const zDur = seLogDur > 0 ? Math.log(entry.metrics.duration / refProfile.duration) / seLogDur : 0;
      if (durRatio >= DURATION_MIN_RATIO && durDiff >= DURATION_MIN_ABS_DIFF && zDur >= DURATION_Z_MEDIUM) {
        const severity = zDur >= DURATION_Z_HIGH && durRatio >= DURATION_SEVERE_RATIO ? 'high' : 'medium';
        const detailLabel = `${entry.identity.modelLabel}（${formatDuration(entry.metrics.duration)} vs ${refLabel} ${formatDuration(refProfile.duration)}，+${formatPct(durRatio)}，误差带 ${formatBandPct(seLogDur)}，${formatZ(zDur)}）`;
        pushHit('duration', {
          entry,
          refKind,
          severity,
          magnitude: durRatio * 50 + zDur * 4,
          detailLabel,
          item: buildItem({
            id: `${refKind}:${entry.identity.entityKey}::duration::${entry.identity.modelKey}`,
            entry,
            metric: 'duration',
            severity,
            magnitude: durRatio * 50 + zDur * 4,
            method: refKind,
            valueText: formatDuration(entry.metrics.duration),
            refText: formatDuration(refProfile.duration),
            refContext: refLabel,
            deltaText: `+${formatPct(durRatio)}`,
            detailLabel,
            recordIds: [entry.id],
            referenceIds: refProfile.referenceIds
          })
        });
      }
    }
  }

  // Detect consistent multi-config drift against baseline/history using Stouffer's combined z
  // when individual configs sit below the single-item threshold.
  for (const [pairBucketKey, pairs] of entityRefPairs) {
    if (pairs.length < DRIFT_MIN_COUNT) continue;
    const splitIdx = pairBucketKey.indexOf('::');
    const refKind = pairBucketKey.slice(0, splitIdx);
    const entityKey = pairBucketKey.slice(splitIdx + 2);
    const refShort = refKind === 'baseline' ? '基线' : '历史';

    if (!referenceHits.has(`${pairBucketKey}::score`)) {
      const lowerCount = pairs.filter(p => p.scoreDelta < -0.5).length;
      const maxDelta = Math.max(...pairs.map(p => p.scoreDelta));
      const meanDelta = mean(pairs.map(p => p.scoreDelta));
      const combinedZ = pairs.reduce((sum, p) => sum + p.zScore, 0) / Math.sqrt(pairs.length);
      if (
        lowerCount / pairs.length >= DRIFT_MIN_RATIO &&
        maxDelta <= SCORE_DRIFT_MAX_GAIN &&
        meanDelta <= -SCORE_DRIFT_MIN_MEAN_DROP &&
        combinedZ <= -DRIFT_Z_MEDIUM
      ) {
        const ordered = [...pairs].sort((a, b) => a.scoreDelta - b.scoreDelta);
        const lead = ordered[0].entry;
        const meanVal = mean(ordered.map(p => p.entry.metrics.score));
        const meanRef = mean(ordered.map(p => p.refProfile.score));
        const worstDelta = ordered[0].scoreDelta;
        const severity = combinedZ <= -DRIFT_Z_HIGH ? 'high' : 'medium';
        const breakdown = ordered
          .slice(0, 3)
          .map(p => `${p.entry.identity.modelLabel} ${formatScore(p.scoreDelta)} 分`)
          .join('、');
        const moreSuffix = ordered.length > 3 ? ` 等 ${ordered.length} 项` : '';
        const detailLabel = `${ordered.length} 项配置一致偏低（均 ${formatScore(meanVal)} vs ${refShort}均 ${formatScore(meanRef)}，均 ${formatScore(meanDelta)} 分，合并 ${formatZ(combinedZ)}，最大 ${formatScore(worstDelta)} 分：${breakdown}${moreSuffix}）`;
        pushReferenceHit(refKind, entityKey, 'score', {
          entry: lead,
          refKind,
          severity,
          magnitude: Math.abs(meanDelta) * 2 + Math.abs(combinedZ) * 4,
          detailLabel,
          item: buildItem({
            id: `${refKind}_drift:${entityKey}::score`,
            entry: lead,
            metric: 'score',
            severity,
            magnitude: Math.abs(meanDelta) * 2 + Math.abs(combinedZ) * 4,
            method: `${refKind}_drift`,
            modelKey: `drift::${refKind}::score::${entityKey}`,
            modelLabel: `${ordered.length} 项配置一致偏低`,
            modelName: `${ordered.length} 项配置一致偏低`,
            thinkLabel: '均值',
            valueText: `均 ${formatScore(meanVal)}`,
            refText: `均 ${formatScore(meanRef)}`,
            refContext: `${refShort}（一致下滑）`,
            deltaText: `均 ${formatScore(meanDelta)} 分`,
            detailLabel,
            searchText: ordered.map(p => p.entry.identity.modelLabel).join(' '),
            recordIds: ordered.map(p => p.entry.id),
            referenceIds: ordered.flatMap(p => p.refProfile.referenceIds)
          })
        });
      }
    }

    if (!referenceHits.has(`${pairBucketKey}::cost`)) {
      const costPairs = pairs.filter(p => p.costRatio !== null && p.costDiff !== null && p.zCost !== null);
      if (costPairs.length >= DRIFT_MIN_COUNT) {
        const higherCount = costPairs.filter(p => p.costRatio > 0.05 && p.costDiff >= COST_MIN_ABS_DIFF).length;
        const minRatio = Math.min(...costPairs.map(p => p.costRatio));
        const meanRatio = mean(costPairs.map(p => p.costRatio));
        const meanDiff = mean(costPairs.map(p => p.costDiff));
        const combinedZ = costPairs.reduce((sum, p) => sum + p.zCost, 0) / Math.sqrt(costPairs.length);
        if (
          higherCount / costPairs.length >= DRIFT_MIN_RATIO &&
          minRatio >= COST_DRIFT_MAX_DROP_RATIO &&
          meanRatio >= COST_DRIFT_MIN_MEAN_RATIO &&
          meanDiff >= COST_MIN_ABS_DIFF &&
          combinedZ >= DRIFT_Z_MEDIUM
        ) {
          const ordered = [...costPairs].sort((a, b) => b.costRatio - a.costRatio);
          const lead = ordered[0].entry;
          const anyBound = ordered.some(p => p.costBound);
          const prefix = anyBound ? '≥' : '';
          const meanVal = mean(ordered.map(p => p.costVal));
          const meanRef = mean(ordered.map(p => p.costBase));
          const severity = combinedZ >= DRIFT_Z_HIGH ? 'high' : 'medium';
          const breakdown = ordered
            .slice(0, 3)
            .map(p => `${p.entry.identity.modelLabel} ${p.costBound ? '≥' : ''}+${formatPct(p.costRatio)}`)
            .join('、');
          const moreSuffix = ordered.length > 3 ? ` 等 ${ordered.length} 项` : '';
          const detailLabel = `${ordered.length} 项配置成本一致偏高（均 ${prefix}${formatUsd(meanVal)} vs ${refShort}均 ${formatUsd(meanRef)}，均 ${prefix}+${formatPct(meanRatio)}，合并 ${formatZ(combinedZ)}：${breakdown}${moreSuffix}）`;
          pushReferenceHit(refKind, entityKey, 'cost', {
            entry: lead,
            refKind,
            severity,
            magnitude: meanRatio * 100 + combinedZ * 4,
            detailLabel,
            item: buildItem({
              id: `${refKind}_drift:${entityKey}::cost`,
              entry: lead,
              metric: 'cost',
              severity,
              magnitude: meanRatio * 100 + combinedZ * 4,
              method: `${refKind}_drift`,
              modelKey: `drift::${refKind}::cost::${entityKey}`,
              modelLabel: `${ordered.length} 项配置成本一致偏高`,
              modelName: `${ordered.length} 项配置成本一致偏高`,
              thinkLabel: '均值',
              valueText: `均 ${prefix}${formatUsd(meanVal)}`,
              refText: `均 ${formatUsd(meanRef)}`,
              refContext: anyBound ? `${refShort}（用量下限）` : `${refShort}（一致偏高）`,
              deltaText: `均 ${prefix}+${formatPct(meanRatio)}`,
              detailLabel,
              searchText: ordered.map(p => p.entry.identity.modelLabel).join(' '),
              recordIds: ordered.map(p => p.entry.id),
              referenceIds: ordered.flatMap(p => p.refProfile.referenceIds)
            })
          });
        }
      }
    }
  }

  for (const [groupKey, hits] of referenceHits) {
    hits.sort((a, b) => b.magnitude - a.magnitude);
    const first = hits[0].entry;
    const refKind = hits[0].refKind;
    const refShort = refKind === 'baseline' ? '基线' : '历史';
    const metric = groupKey.split('::').pop();
    const severity = hits.some(h => h.severity === 'high') || hits.length >= 2 ? 'high' : 'medium';
    const verb = metric === 'score' ? `低于${refShort}` : metric === 'cost' ? `成本高于${refShort}` : `耗时慢于${refShort}`;
    const summary =
      hits.length > 1 ? `在 ${hits.length} 个模型配置上均${verb}：${summarizeModels(hits)}` : `${verb}：${hits[0].detailLabel}`;
    const allRecordIds = [...new Set(hits.flatMap(h => h.item?.recordIds || [h.entry.id]))];
    findings.push({
      id: `${refKind}:${groupKey.slice(refKind.length + 2)}`,
      method: refKind,
      scope: hits.length > 1 || allRecordIds.length > 1 ? 'channel' : 'model',
      metric,
      severity,
      magnitude: hits[0].magnitude + (hits.length - 1) * 10,
      modelCount: allRecordIds.length,
      providerKey: first.identity.providerKey,
      providerLabel: first.identity.providerLabel,
      accountRaw: first.identity.accountRaw,
      summary,
      recordIds: allRecordIds,
      items: hits.map(h => h.item)
    });
  }

  // --- 2. Within-provider account anomaly (clustering / pairwise) ---
  const byProviderModel = new Map();
  for (const entry of wrapped) {
    const key = `${entry.identity.providerKey}::${entry.identity.modelKey}`;
    let list = byProviderModel.get(key);
    if (!list) {
      list = [];
      byProviderModel.set(key, list);
    }
    list.push(entry);
  }

  const accountAnomalyKeys = new Set(); // `${entityKey}::${modelKey}::${metric}`
  const accountHits = new Map(); // `${entityKey}::${metric}` -> hit[]

  for (const list of byProviderModel.values()) {
    const reps = pickRepresentativePerKey(list, entry => entry.identity.accountKey);
    if (reps.length < 2) continue;
    comparableGroups++;

    const scoreOut = detectScoreOutliers(reps, errorModel);
    if (scoreOut) {
      const refIds = scoreOut.reference.map(e => e.id);
      for (const outlier of scoreOut.outliers) {
        const diff = outlier.metrics.score - scoreOut.referenceMean;
        const severity = diff <= -15 ? 'high' : 'medium';
        const key = `${outlier.identity.entityKey}::score`;
        accountAnomalyKeys.add(`${outlier.identity.entityKey}::${outlier.identity.modelKey}::score`);
        let bucket = accountHits.get(key);
        if (!bucket) {
          bucket = [];
          accountHits.set(key, bucket);
        }
        const anomHint = sampleAnomalyHint(outlier);
        const detailLabel = `${outlier.identity.modelLabel}（${formatScore(outlier.metrics.score)} vs 同渠道其余 ${scoreOut.reference.length} 个账号均分 ${formatScore(scoreOut.referenceMean)}，${formatScore(diff)} 分${anomHint ? `，${anomHint}` : ''}）`;
        bucket.push({
          entry: outlier,
          severity,
          magnitude: Math.abs(diff),
          refCount: scoreOut.reference.length,
          detailLabel,
          item: buildItem({
            id: `account:${key}::${outlier.identity.modelKey}`,
            entry: outlier,
            metric: 'score',
            severity,
            magnitude: Math.abs(diff),
            method: 'cluster',
            valueText: formatScore(outlier.metrics.score),
            refText: formatScore(scoreOut.referenceMean),
            refContext: `同渠道 ${scoreOut.reference.length} 账号`,
            deltaText: `${formatScore(diff)} 分`,
            detailLabel,
            recordIds: [outlier.id],
            referenceIds: refIds
          })
        });
      }
    }

    const costOut = detectCostOutliers(reps, errorModel);
    if (costOut) {
      const refIds = costOut.reference.map(e => e.id);
      for (const outlier of costOut.outliers) {
        const val = outlier.metrics.effectiveCost;
        const bound = outlier.metrics.costIsLowerBound;
        const prefix = bound ? '≥' : '';
        const ratio = val / costOut.referenceMedian - 1;
        const severity = ratio >= 0.7 ? 'high' : 'medium';
        const key = `${outlier.identity.entityKey}::cost`;
        accountAnomalyKeys.add(`${outlier.identity.entityKey}::${outlier.identity.modelKey}::cost`);
        let bucket = accountHits.get(key);
        if (!bucket) {
          bucket = [];
          accountHits.set(key, bucket);
        }
        const valueText = `${prefix}${formatUsd(val)}`;
        const deltaText = `${prefix}+${formatPct(ratio)}`;
        const detailLabel = `${outlier.identity.modelLabel}（${valueText} vs 同渠道其余 ${costOut.reference.length} 个账号 ${formatUsd(costOut.referenceMedian)}，${deltaText}${bound ? '，用量不完整' : ''}）`;
        bucket.push({
          entry: outlier,
          severity,
          magnitude: ratio * 100,
          refCount: costOut.reference.length,
          detailLabel,
          item: buildItem({
            id: `account:${key}::${outlier.identity.modelKey}`,
            entry: outlier,
            metric: 'cost',
            severity,
            magnitude: ratio * 100,
            method: 'cluster',
            valueText,
            refText: formatUsd(costOut.referenceMedian),
            refContext: bound ? `同渠道 ${costOut.reference.length} 账号（用量下限）` : `同渠道 ${costOut.reference.length} 账号`,
            deltaText,
            detailLabel,
            recordIds: [outlier.id],
            referenceIds: refIds
          })
        });
      }
    }
  }

  for (const [groupKey, hits] of accountHits) {
    hits.sort((a, b) => b.magnitude - a.magnitude);
    const first = hits[0].entry;
    const metric = groupKey.split('::').pop();
    const severity = hits.some(h => h.severity === 'high') || hits.length >= 2 ? 'high' : 'medium';
    const verb = metric === 'score' ? '得分显著低于同渠道其他账号' : '成本显著高于同渠道其他账号';
    const summary =
      hits.length > 1 ? `在 ${hits.length} 个模型配置上均${verb}：${summarizeModels(hits)}` : `${verb}：${hits[0].detailLabel}`;
    findings.push({
      id: `account:${groupKey}`,
      method: 'cluster',
      scope: 'account',
      metric,
      severity,
      magnitude: hits[0].magnitude + (hits.length - 1) * 10,
      modelCount: hits.length,
      providerKey: first.identity.providerKey,
      providerLabel: first.identity.providerLabel,
      accountRaw: first.identity.accountRaw,
      summary,
      recordIds: hits.map(h => h.entry.id),
      items: hits.map(h => h.item)
    });
  }

  // --- 3. Cross-channel clustering & pairwise comparison (aggregated per channel first) ---
  const byModel = new Map();
  for (const entry of wrapped) {
    let list = byModel.get(entry.identity.modelKey);
    if (!list) {
      list = [];
      byModel.set(entry.identity.modelKey, list);
    }
    list.push(entry);
  }

  const channelHits = new Map(); // `${providerKey}::${metric}` -> hit[]

  for (const list of byModel.values()) {
    const reps = pickRepresentativePerKey(list, entry => entry.identity.entityKey);
    const byProvider = new Map();
    for (const entry of reps) {
      let bucket = byProvider.get(entry.identity.providerKey);
      if (!bucket) {
        bucket = [];
        byProvider.set(entry.identity.providerKey, bucket);
      }
      bucket.push(entry);
    }
    if (byProvider.size < 2) continue;
    comparableGroups++;

    const scoreChannelNodes = [];
    for (const [providerKey, entries] of byProvider) {
      const normal = entries.filter(e => !accountAnomalyKeys.has(`${e.identity.entityKey}::${e.identity.modelKey}::score`));
      const baseEntries = normal.length ? normal : entries;
      const scores = baseEntries
        .map(e => e.metrics.score)
        .filter(finite)
        .sort((a, b) => a - b);
      if (!scores.length) continue;
      const repScore = median(scores);
      const repEntry = closestEntryByValue(baseEntries, repScore, e => e.metrics.score);
      const allScores = entries.map(e => e.metrics.score).filter(finite);
      scoreChannelNodes.push({
        providerKey,
        providerLabel: repEntry.identity.providerLabel,
        entry: repEntry,
        entries,
        baseEntries,
        minScore: Math.min(...allScores),
        metrics: { score: repScore }
      });
    }

    const scoreOut = detectScoreOutliers(scoreChannelNodes, errorModel);
    if (scoreOut) {
      const refEntries = scoreOut.reference.flatMap(node => node.baseEntries);
      const refScores = refEntries.map(e => e.metrics.score).filter(finite);
      const refScoreMean = refScores.length ? mean(refScores) : scoreOut.referenceMean;
      const refIds = refEntries.map(e => e.id);
      const refContext = summarizeProviderRefs(scoreOut.reference, refEntries);

      for (const outlierNode of scoreOut.outliers) {
        const diff = outlierNode.metrics.score - refScoreMean;
        const worstDiff = outlierNode.minScore - refScoreMean;
        const severity = diff <= -15 ? 'high' : 'medium';
        const bucketKey = `${outlierNode.providerKey}::score`;
        let bucket = channelHits.get(bucketKey);
        if (!bucket) {
          bucket = [];
          channelHits.set(bucketKey, bucket);
        }
        const multiAcc = outlierNode.entries.length > 1;
        const valueText = multiAcc ? `中位 ${formatScore(outlierNode.metrics.score)}` : formatScore(outlierNode.metrics.score);
        const deltaText =
          multiAcc && Math.abs(worstDiff - diff) >= 2 ? `${formatScore(diff)} ~ ${formatScore(worstDiff)} 分` : `${formatScore(diff)} 分`;
        const refLabel = scoreOut.isPairwise
          ? `对照渠道 ${scoreOut.reference[0].providerLabel}（${formatScore(refScoreMean)}）`
          : `同组高分簇 ${refEntries.length} 项均分 ${formatScore(refScoreMean)}`;
        const anomHint = sampleAnomalyHint(outlierNode.entry);
        const detailLabel = `${outlierNode.entry.identity.modelLabel}（${valueText} vs ${refLabel}，${deltaText}${anomHint ? `，${anomHint}` : ''}）`;
        const orderedIds = [outlierNode.entry.id, ...outlierNode.entries.map(e => e.id).filter(id => id !== outlierNode.entry.id)];
        bucket.push({
          entry: outlierNode.entry,
          entries: outlierNode.entries,
          severity,
          magnitude: Math.abs(diff),
          detailLabel,
          item: buildItem({
            id: `channel:${bucketKey}::${outlierNode.entry.identity.modelKey}`,
            entry: outlierNode.entry,
            metric: 'score',
            severity,
            magnitude: Math.abs(diff),
            method: 'cluster',
            valueText,
            refText: formatScore(refScoreMean),
            refContext,
            deltaText,
            detailLabel,
            recordIds: orderedIds,
            referenceIds: refIds
          })
        });
      }
    }

    const costChannelNodes = [];
    for (const [providerKey, entries] of byProvider) {
      const normal = entries.filter(e => !accountAnomalyKeys.has(`${e.identity.entityKey}::${e.identity.modelKey}::cost`));
      const baseEntries = normal.length ? normal : entries;
      const completeBase = baseEntries.filter(e => finite(e.metrics.cost) && e.metrics.cost > 0);
      const validBase = completeBase.length
        ? completeBase
        : baseEntries.filter(e => finite(e.metrics.effectiveCost) && e.metrics.effectiveCost > 0);
      if (!validBase.length) continue;
      const baseIsLowerBound = !completeBase.length;
      const baseVals = validBase.map(e => e.metrics.effectiveCost).sort((a, b) => a - b);
      const repVal = median(baseVals);
      const repEntry = closestEntryByValue(validBase, repVal, e => e.metrics.effectiveCost);
      const allValid = entries.filter(e => finite(e.metrics.effectiveCost) && e.metrics.effectiveCost > 0);
      const maxVal = Math.max(...allValid.map(e => e.metrics.effectiveCost));
      costChannelNodes.push({
        providerKey,
        providerLabel: repEntry.identity.providerLabel,
        entry: repEntry,
        entries: allValid,
        baseEntries: validBase,
        maxCost: maxVal,
        metrics: { effectiveCost: repVal, costIsLowerBound: baseIsLowerBound }
      });
    }

    const costOut = detectCostOutliers(costChannelNodes, errorModel);
    if (costOut) {
      const refEntries = costOut.reference.flatMap(node => node.baseEntries);
      const refVals = refEntries
        .map(e => e.metrics.cost)
        .filter(c => finite(c) && c > 0)
        .sort((a, b) => a - b);
      const refMed = refVals.length ? median(refVals) : costOut.referenceMedian;
      const refIds = refEntries.map(e => e.id);
      const refContext = summarizeProviderRefs(costOut.reference, refEntries);

      for (const outlierNode of costOut.outliers) {
        const repVal = outlierNode.metrics.effectiveCost;
        const bound = outlierNode.metrics.costIsLowerBound;
        const prefix = bound ? '≥' : '';
        const ratio = repVal / refMed - 1;
        const maxRatio = outlierNode.maxCost / refMed - 1;
        const severity = ratio >= 0.7 ? 'high' : 'medium';
        const bucketKey = `${outlierNode.providerKey}::cost`;
        let bucket = channelHits.get(bucketKey);
        if (!bucket) {
          bucket = [];
          channelHits.set(bucketKey, bucket);
        }
        const multiAcc = outlierNode.entries.length > 1;
        const valueText = multiAcc ? `中位 ${prefix}${formatUsd(repVal)}` : `${prefix}${formatUsd(repVal)}`;
        const deltaText =
          multiAcc && maxRatio - ratio >= 0.15
            ? `${prefix}+${formatPct(ratio)} ~ +${formatPct(maxRatio)}`
            : `${prefix}+${formatPct(ratio)}`;
        const refLabel = costOut.isPairwise
          ? `对照渠道 ${costOut.reference[0].providerLabel}（${formatUsd(refMed)}）`
          : `同组低成本簇 ${refEntries.length} 项中位 ${formatUsd(refMed)}`;
        const detailLabel = `${outlierNode.entry.identity.modelLabel}（${valueText} vs ${refLabel}，${deltaText}${bound ? '，用量不完整' : ''}）`;
        const orderedIds = [outlierNode.entry.id, ...outlierNode.entries.map(e => e.id).filter(id => id !== outlierNode.entry.id)];
        bucket.push({
          entry: outlierNode.entry,
          entries: outlierNode.entries,
          severity,
          magnitude: ratio * 100,
          detailLabel,
          item: buildItem({
            id: `channel:${bucketKey}::${outlierNode.entry.identity.modelKey}`,
            entry: outlierNode.entry,
            metric: 'cost',
            severity,
            magnitude: ratio * 100,
            method: 'cluster',
            valueText,
            refText: formatUsd(refMed),
            refContext: bound ? `${refContext}（用量下限）` : refContext,
            deltaText,
            detailLabel,
            recordIds: orderedIds,
            referenceIds: refIds
          })
        });
      }
    }
  }

  for (const [groupKey, hits] of channelHits) {
    hits.sort((a, b) => b.magnitude - a.magnitude);
    const first = hits[0].entry;
    const metric = groupKey.split('::').pop();
    const severity = hits.some(h => h.severity === 'high') || hits.length >= 2 ? 'high' : 'medium';
    const distinctAccounts = new Set(hits.flatMap(h => h.entries.map(e => e.identity.accountRaw)).filter(Boolean));
    const accountRaw = distinctAccounts.size === 1 ? [...distinctAccounts][0] : '';
    const verb = metric === 'score' ? '显著低于同模型其他渠道' : '成本显著高于同模型其他渠道';
    const summary =
      hits.length > 1 ? `在 ${hits.length} 个模型配置上均${verb}：${summarizeModels(hits)}` : `${verb}：${hits[0].detailLabel}`;
    findings.push({
      id: `channel:${groupKey}`,
      method: 'cluster',
      scope: hits.length > 1 ? 'channel' : 'model',
      metric,
      severity,
      magnitude: hits[0].magnitude + (hits.length - 1) * 10,
      modelCount: hits.length,
      providerKey: first.identity.providerKey,
      providerLabel: first.identity.providerLabel,
      accountRaw,
      summary,
      recordIds: hits.map(h => h.entry.id),
      items: hits.map(h => h.item)
    });
  }

  const metricRank = { score: 0, cost: 1, duration: 2 };
  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    if (a.modelCount !== b.modelCount) return b.modelCount - a.modelCount;
    if (metricRank[a.metric] !== metricRank[b.metric]) return metricRank[a.metric] - metricRank[b.metric];
    if (b.magnitude !== a.magnitude) return b.magnitude - a.magnitude;
    return a.id.localeCompare(b.id);
  });

  // --- 4. Group findings by entity (account vs channel) for structured display ---
  const groupMap = new Map();
  for (const finding of findings) {
    const isAccountGroup =
      finding.scope === 'account' || ((finding.method === 'baseline' || finding.method === 'history') && Boolean(finding.accountRaw));
    const kind = isAccountGroup ? 'account' : 'channel';
    const groupId = isAccountGroup ? `account:${finding.providerKey}::${finding.accountRaw}` : `channel:${finding.providerKey}`;
    let group = groupMap.get(groupId);
    if (!group) {
      group = {
        id: groupId,
        kind,
        providerKey: finding.providerKey,
        providerLabel: finding.providerLabel,
        accountRaw: isAccountGroup ? finding.accountRaw : '',
        accountCount: isAccountGroup ? 1 : (providerDistinctAccounts.get(finding.providerKey)?.size ?? 0),
        severity: finding.severity,
        maxMagnitude: finding.magnitude,
        metrics: { score: 0, cost: 0, duration: 0 },
        items: [],
        recordIds: [],
        findingIds: []
      };
      groupMap.set(groupId, group);
    }
    if (finding.severity === 'high') group.severity = 'high';
    if (finding.magnitude > group.maxMagnitude) group.maxMagnitude = finding.magnitude;
    group.findingIds.push(finding.id);
    for (const item of finding.items || []) {
      group.items.push(item);
      if (item.metric in group.metrics) group.metrics[item.metric]++;
      for (const id of item.recordIds) {
        if (!group.recordIds.includes(id)) group.recordIds.push(id);
      }
    }
  }

  const groups = [...groupMap.values()].map(group => {
    const mergedByKey = new Map();
    for (const item of group.items) {
      const mergeKey = `${item.metric}::${item.modelKey}::${item.primaryRecordId}`;
      const existing = mergedByKey.get(mergeKey);
      if (!existing) {
        mergedByKey.set(mergeKey, {
          ...item,
          comparisons: [
            {
              method: item.method,
              valueText: item.valueText,
              refText: item.refText,
              refContext: item.refContext,
              deltaText: item.deltaText,
              magnitude: item.magnitude
            }
          ]
        });
        continue;
      }
      const better =
        (item.severity === 'high' && existing.severity !== 'high') ||
        (item.severity === existing.severity && item.magnitude > existing.magnitude);
      const nextComparisons = [...existing.comparisons];
      if (!nextComparisons.some(c => c.refContext === item.refContext && c.refText === item.refText)) {
        nextComparisons.push({
          method: item.method,
          valueText: item.valueText,
          refText: item.refText,
          refContext: item.refContext,
          deltaText: item.deltaText,
          magnitude: item.magnitude
        });
      }
      nextComparisons.sort((a, b) => b.magnitude - a.magnitude || a.refContext.localeCompare(b.refContext));
      const mergedRecordIds = [...new Set([...existing.recordIds, ...item.recordIds])];
      const mergedRefIds = [...new Set([...existing.referenceIds, ...item.referenceIds])];
      const primary = better ? item : existing;
      mergedByKey.set(mergeKey, {
        ...primary,
        severity: existing.severity === 'high' || item.severity === 'high' ? 'high' : primary.severity,
        magnitude: Math.max(existing.magnitude, item.magnitude),
        recordIds: mergedRecordIds,
        referenceIds: mergedRefIds,
        primaryRecordId: primary.primaryRecordId,
        comparisons: nextComparisons
      });
    }
    group.items = [...mergedByKey.values()];
    group.metrics = { score: 0, cost: 0, duration: 0 };
    for (const item of group.items) {
      if (item.metric in group.metrics) group.metrics[item.metric]++;
    }
    group.items.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
      if (metricRank[a.metric] !== metricRank[b.metric]) return metricRank[a.metric] - metricRank[b.metric];
      if (b.magnitude !== a.magnitude) return b.magnitude - a.magnitude;
      return a.id.localeCompare(b.id);
    });
    return group;
  });

  groups.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'account' ? -1 : 1;
    if (b.items.length !== a.items.length) return b.items.length - a.items.length;
    if (b.maxMagnitude !== a.maxMagnitude) return b.maxMagnitude - a.maxMagnitude;
    return a.id.localeCompare(b.id);
  });

  return { findings, groups, comparableGroups, baselinePairs, historyPairs, errorModel };
}
