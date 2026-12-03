import { describe, expect, test } from 'bun:test';
import { assessment_task_snapshot, load_assessment_bank } from '../src/assessment_bank.ts';
import { project_run_observations } from '../src/assessment_baselines.ts';
import { capture_assessment_sources } from '../src/assessment_provenance.ts';
import { assessment_sample_protocol, execution_protocol_hash } from '../src/run_protocol.ts';
import { analyzeAnomalies, partition1D } from '../web/anomaly-analysis.js';
import { assessmentChartMetric, observationSampleAnomalies } from '../web/assessment-chart-metric.js';
import { observationPickerRecords } from '../web/data-adapter.js';

function makeRecord({
    id,
    source = 'run',
    bank_version = '2.0',
    status = 'completed',
    provider = 'chan-a',
    account = 'gateway-default',
    accountEvidence = 'gateway_binding',
    model = 'gpt-6-luna',
    modelDisplayName = 'GPT-6 Luna',
    think = 'high',
    score = 90,
    costPerRound = 0.1,
    costLowerBoundPerRound = null,
    tokensPerRound = null,
    tokensLowerBoundPerRound = null,
    unpriced = false,
    durationPerRound = 30,
    rounds = 3,
    created_at = '2026-11-24T10:00:00Z',
    run_id = `run-${id}`,
    target_id = `target-${id}`,
    assessment_protocol_sha256 = 'proto-default',
    exclusionReason = null,
    usageLowerBound = null,
    sampleAnomalies = null,
    tasks = null
} = {}) {
    const isGateway = accountEvidence === 'gateway_binding';
    const hasAccounting = costLowerBoundPerRound !== null || tokensLowerBoundPerRound !== null || unpriced;
    const unknownUsageAttempts = tokensLowerBoundPerRound !== null ? 1 : 0;
    const unknownCostAttempts = unpriced
        ? unknownUsageAttempts + 1
        : costLowerBoundPerRound !== null
          ? Math.max(1, unknownUsageAttempts)
          : 0;
    const original = {
        id,
        source,
        bank_version,
        status,
        run_id,
        target_id,
        provider_id: provider,
        account_ref: account,
        account_evidence: accountEvidence,
        model,
        model_display_name: modelDisplayName,
        thinking: think,
        rounds,
        score: score === null ? null : score / 100,
        estimated_cost_usd: costPerRound === null ? null : costPerRound * rounds,
        ...(tokensPerRound !== null
            ? {
                  usage: {
                      input_tokens: Math.round(tokensPerRound * rounds * 0.7),
                      output_tokens: Math.round(tokensPerRound * rounds * 0.3)
                  }
              }
            : {}),
        ...(hasAccounting
            ? {
                  usage_accounting: {
                      estimated_cost_usd_lower_bound: unpriced
                          ? 0
                          : costLowerBoundPerRound !== null
                            ? costLowerBoundPerRound * rounds
                            : costPerRound !== null
                              ? costPerRound * rounds
                              : 0,
                      ...(tokensLowerBoundPerRound !== null
                          ? {
                                usage_lower_bound: {
                                    input_tokens: Math.round(tokensLowerBoundPerRound * rounds * 0.7),
                                    output_tokens: Math.round(tokensLowerBoundPerRound * rounds * 0.3)
                                }
                            }
                          : {}),
                      unknown_usage_attempts: unknownUsageAttempts,
                      unknown_cost_attempts: unknownCostAttempts,
                      attempts: 36 + Math.max(unknownUsageAttempts, unknownCostAttempts)
                  }
              }
            : {}),
        elapsed_seconds: durationPerRound === null ? null : durationPerRound * rounds,
        ...(assessment_protocol_sha256 !== undefined ? { assessment_protocol_sha256 } : {}),
        ...(tasks ? { tasks } : {}),
        created_at
    };
    return {
        id,
        source,
        bank_version,
        run_id,
        target_id,
        providerId: `provider:${provider}`,
        providerName: provider,
        accountId: isGateway ? `gateway-binding:${account}` : `account:${account}`,
        accountDisplayId: isGateway ? '实际账号未记录' : account,
        model,
        modelDisplayName,
        think,
        score,
        cost: costPerRound,
        exclusionReason,
        usageLowerBound,
        sampleAnomalies,
        created_at,
        original
    };
}

describe('partition1D', () => {
    test('splits clear high-score cluster from low-score outliers deterministically', () => {
        const items = [92, 91, 90, 89, 64, 58].map((v, i) => ({ id: `p${i}`, v }));
        const split = partition1D(items, item => item.v);
        expect(split).not.toBeNull();
        expect(split.low.map(i => i.v)).toEqual([58, 64]);
        expect(split.high.map(i => i.v)).toEqual([89, 90, 91, 92]);
        expect(split.gap).toBe(25);
        expect(split.r2).toBeGreaterThan(0.9);
    });

    test('returns null for fewer than 3 items or identical values', () => {
        expect(partition1D([{ v: 10 }, { v: 90 }], i => i.v)).toBeNull();
        expect(partition1D([{ v: 80 }, { v: 80 }, { v: 80 }], i => i.v)).toBeNull();
    });
});

describe('analyzeAnomalies', () => {
    test('detects baseline score drop, cost inflation, and aggregates multi-model channel degradation', () => {
        const baseA = makeRecord({
            id: 'base-a',
            source: 'baseline',
            provider: 'official',
            model: 'm1',
            modelDisplayName: 'Model A',
            score: 92,
            costPerRound: 0.1,
            durationPerRound: 25
        });
        const baseB = makeRecord({
            id: 'base-b',
            source: 'baseline',
            provider: 'official',
            model: 'm2',
            modelDisplayName: 'Model B',
            score: 88,
            costPerRound: 0.12,
            durationPerRound: 25
        });
        const badA = makeRecord({
            id: 'run-a',
            provider: 'proxy-x',
            model: 'm1',
            modelDisplayName: 'Model A',
            score: 72,
            costPerRound: 0.18,
            durationPerRound: 28
        });
        const badB = makeRecord({
            id: 'run-b',
            provider: 'proxy-x',
            model: 'm2',
            modelDisplayName: 'Model B',
            score: 70,
            costPerRound: 0.22,
            durationPerRound: 28
        });

        const res = analyzeAnomalies([badA, badB], { baselinePool: [baseA, baseB, badA, badB] });
        expect(res.baselinePairs).toBe(2);

        const scoreFinding = res.findings.find(f => f.method === 'baseline' && f.metric === 'score');
        expect(scoreFinding).toBeDefined();
        expect(scoreFinding.scope).toBe('channel');
        expect(scoreFinding.severity).toBe('high');
        expect(scoreFinding.modelCount).toBe(2);
        expect(scoreFinding.providerLabel).toBe('proxy-x');
        expect(scoreFinding.summary).toContain('2 个模型配置');
        expect(scoreFinding.recordIds).toEqual(['run-a', 'run-b']);

        const costFinding = res.findings.find(f => f.method === 'baseline' && f.metric === 'cost');
        expect(costFinding).toBeDefined();
        expect(costFinding.modelCount).toBe(2);
        expect(costFinding.summary).toContain('成本高于基线');
    });

    test('detects low-score cluster outliers across channels without baselines', () => {
        const records = [
            makeRecord({ id: 'c1', provider: 'chan-1', score: 92 }),
            makeRecord({ id: 'c2', provider: 'chan-2', score: 91 }),
            makeRecord({ id: 'c3', provider: 'chan-3', score: 90 }),
            makeRecord({ id: 'c4', provider: 'chan-4', score: 88 }),
            makeRecord({ id: 'c5', provider: 'chan-bad-1', score: 66 }),
            makeRecord({ id: 'c6', provider: 'chan-bad-2', score: 60 })
        ];
        const res = analyzeAnomalies(records);
        expect(res.comparableGroups).toBeGreaterThanOrEqual(1);
        const scoreFindings = res.findings.filter(f => f.method === 'cluster' && f.metric === 'score');
        expect(scoreFindings).toHaveLength(2);
        expect(scoreFindings.map(f => f.providerLabel).sort()).toEqual(['chan-bad-1', 'chan-bad-2']);
        expect(scoreFindings[0].summary).toContain('同组高分簇 4 项均分');
    });

    test('detects high-cost channel outliers and aggregates across multiple models', () => {
        const records = [
            makeRecord({ id: 'a1', provider: 'chan-a', model: 'm1', modelDisplayName: 'M1', score: 90, costPerRound: 0.08 }),
            makeRecord({ id: 'b1', provider: 'chan-b', model: 'm1', modelDisplayName: 'M1', score: 91, costPerRound: 0.09 }),
            makeRecord({ id: 'c1', provider: 'chan-expensive', model: 'm1', modelDisplayName: 'M1', score: 90, costPerRound: 0.2 }),
            makeRecord({ id: 'a2', provider: 'chan-a', model: 'm2', modelDisplayName: 'M2', score: 86, costPerRound: 0.05 }),
            makeRecord({ id: 'b2', provider: 'chan-b', model: 'm2', modelDisplayName: 'M2', score: 85, costPerRound: 0.06 }),
            makeRecord({ id: 'c2', provider: 'chan-expensive', model: 'm2', modelDisplayName: 'M2', score: 86, costPerRound: 0.14 })
        ];
        const res = analyzeAnomalies(records);
        const costFindings = res.findings.filter(f => f.metric === 'cost');
        expect(costFindings).toHaveLength(1);
        expect(costFindings[0].providerLabel).toBe('chan-expensive');
        expect(costFindings[0].modelCount).toBe(2);
        expect(costFindings[0].severity).toBe('high');
        expect(costFindings[0].summary).toContain('2 个模型配置上均成本显著高于同模型其他渠道');
    });

    test('detects within-provider account anomaly without duplicating as cross-channel noise', () => {
        const records = [
            makeRecord({
                id: 'acc-1',
                provider: 'chatgpt-main',
                account: 'alice@example.com',
                accountEvidence: 'gateway_account_binding',
                score: 92
            }),
            makeRecord({
                id: 'acc-2',
                provider: 'chatgpt-main',
                account: 'bob@example.com',
                accountEvidence: 'gateway_account_binding',
                score: 90
            }),
            makeRecord({
                id: 'acc-3',
                provider: 'chatgpt-main',
                account: 'carol@example.com',
                accountEvidence: 'gateway_account_binding',
                score: 91
            }),
            makeRecord({
                id: 'acc-bad',
                provider: 'chatgpt-main',
                account: 'bad@example.com',
                accountEvidence: 'gateway_account_binding',
                score: 58
            }),
            makeRecord({ id: 'other-chan', provider: 'other-provider', score: 91 })
        ];
        const res = analyzeAnomalies(records);
        const accountFindings = res.findings.filter(f => f.scope === 'account');
        expect(accountFindings).toHaveLength(1);
        expect(accountFindings[0].providerLabel).toBe('chatgpt-main');
        expect(accountFindings[0].accountRaw).toBe('bad@example.com');
        expect(accountFindings[0].summary).toContain('得分显著低于同渠道其他账号');

        // Should not emit a duplicate cross-channel finding for the same single-account anomaly
        const crossFindings = res.findings.filter(f => f.scope !== 'account');
        expect(crossFindings).toHaveLength(0);
    });

    test('supports pairwise comparison when only two channels exist', () => {
        const records = [
            makeRecord({ id: 'good', provider: 'chan-good', score: 91, costPerRound: 0.1 }),
            makeRecord({ id: 'weak', provider: 'chan-weak', score: 74, costPerRound: 0.22 })
        ];
        const res = analyzeAnomalies(records);
        expect(res.findings.some(f => f.providerLabel === 'chan-weak' && f.metric === 'score')).toBe(true);
        expect(res.findings.some(f => f.providerLabel === 'chan-weak' && f.metric === 'cost')).toBe(true);
    });

    test('never mixes different models or Thinking levels and stays clean when channels perform similarly', () => {
        const records = [
            makeRecord({ id: 'h1', provider: 'chan-a', model: 'm1', think: 'high', score: 92, costPerRound: 0.12 }),
            makeRecord({ id: 'h2', provider: 'chan-b', model: 'm1', think: 'high', score: 90, costPerRound: 0.13 }),
            makeRecord({ id: 'l1', provider: 'chan-a', model: 'm1', think: 'low', score: 65, costPerRound: 0.04 }),
            makeRecord({ id: 'm2', provider: 'chan-b', model: 'm2', think: 'high', score: 50, costPerRound: 0.02 })
        ];
        const res = analyzeAnomalies(records);
        expect(res.findings).toHaveLength(0);
        expect(res.comparableGroups).toBe(1);
    });

    test('matches same model across channels with different route prefixes and display punctuation', () => {
        const baseline = makeRecord({
            id: 'base-openai',
            source: 'baseline',
            provider: 'homelab / openai',
            model: 'homelab/openai/gpt-6-luna',
            modelDisplayName: 'GPT-6 Luna',
            think: 'high',
            score: 73.1,
            costPerRound: 0.048
        });
        const codexRun = makeRecord({
            id: 'run-codex',
            provider: 'homelab / codex',
            model: 'homelab/codex/gpt-6-luna',
            modelDisplayName: 'GPT-6-Luna',
            think: 'high',
            score: 57.3,
            costPerRound: 0.047
        });
        const costPeers = [
            makeRecord({
                id: 'sol-codex',
                provider: 'homelab / codex',
                model: 'homelab/codex/gpt-6.2-sol',
                modelDisplayName: 'GPT-6.2-Sol',
                think: 'low',
                score: 89.9,
                costPerRound: 0.6567
            }),
            makeRecord({
                id: 'sol-chatgpt',
                provider: 'homelab / chatgpt-api',
                model: 'homelab/chatgpt-api/gpt-6.2-sol',
                modelDisplayName: 'GPT-6.2-Sol',
                think: 'low',
                score: 88.8,
                costPerRound: 0.2279
            }),
            makeRecord({
                id: 'sol-openai',
                provider: 'homelab / openai',
                model: 'homelab/openai/gpt-6.2-sol',
                modelDisplayName: 'GPT-6.2-Sol',
                think: 'low',
                score: 90.3,
                costPerRound: 0.214
            })
        ];

        const res = analyzeAnomalies([baseline, codexRun, ...costPeers]);
        expect(res.baselinePairs).toBe(1);
        expect(res.comparableGroups).toBe(2);
        expect(res.findings.some(f => f.method === 'baseline' && f.providerLabel === 'homelab / codex' && f.metric === 'score')).toBe(true);
        expect(res.findings.some(f => f.method === 'cluster' && f.providerLabel === 'homelab / codex' && f.metric === 'cost')).toBe(true);
    });

    test('aggregates cross-channel comparisons per channel so unequal account counts and extreme accounts do not hide or skew channel anomalies', () => {
        const codexHigh = [
            ['codex-hi-1', 'a@outlook.com', 0.989],
            ['codex-hi-2', 'b@outlook.com', 0.959],
            ['codex-hi-3', 'c@outlook.com', 0.955]
        ].map(([id, account, costPerRound]) =>
            makeRecord({
                id,
                provider: 'codex',
                account,
                accountEvidence: 'gateway_account_binding',
                model: 'gpt-6.1-sol',
                modelDisplayName: 'GPT-6.1-Sol',
                think: 'medium',
                score: 85,
                costPerRound
            })
        );
        const codexNormal = [
            ['codex-ok-1', 'n1@gmx.com', 0.632],
            ['codex-ok-2', 'n2@gmx.com', 0.623],
            ['codex-ok-3', 'n3@gmx.com', 0.622],
            ['codex-ok-4', 'n4@gmx.com', 0.62]
        ].map(([id, account, costPerRound]) =>
            makeRecord({
                id,
                provider: 'codex',
                account,
                accountEvidence: 'gateway_account_binding',
                model: 'gpt-6.1-sol',
                modelDisplayName: 'GPT-6.1-Sol',
                think: 'medium',
                score: 85,
                costPerRound
            })
        );
        const chatgptPeers = [
            ['cg-1', 'n1@gmx.com', 0.284],
            ['cg-2', 'a@outlook.com', 0.28],
            ['cg-3', 'n2@gmx.com', 0.261],
            ['cg-4', 'n3@gmx.com', 0.248],
            ['cg-5', 'n4@gmx.com', 0.245]
        ].map(([id, account, costPerRound]) =>
            makeRecord({
                id,
                provider: 'chatgpt-api',
                account,
                accountEvidence: 'gateway_account_binding',
                model: 'gpt-6.1-sol',
                modelDisplayName: 'GPT-6.1-Sol',
                think: 'medium',
                score: 85,
                costPerRound
            })
        );

        const res = analyzeAnomalies([...codexHigh, ...codexNormal, ...chatgptPeers]);

        // 3 within-channel account anomalies + 1 channel-wide anomaly even though codex has more accounts (7 vs 5)
        const accountGroups = res.groups.filter(g => g.kind === 'account');
        const channelGroups = res.groups.filter(g => g.kind === 'channel');
        expect(accountGroups).toHaveLength(3);
        expect(channelGroups).toHaveLength(1);
        expect(channelGroups[0].providerLabel).toBe('codex');
        expect(channelGroups[0].accountCount).toBe(7);

        const channelItem = channelGroups[0].items[0];
        expect(channelItem.valueText).toBe('中位 $0.623');
        expect(channelItem.refText).toBe('$0.261');
        expect(channelItem.recordIds).toHaveLength(7);
        expect(channelItem.referenceIds).toHaveLength(5);

        const accountItem = accountGroups[0].items[0];
        expect(accountItem.recordIds).toHaveLength(1);
        expect(accountItem.referenceIds).toEqual(expect.arrayContaining(['codex-ok-1', 'codex-ok-2', 'codex-ok-3', 'codex-ok-4']));
    });

    test('merges duplicate baseline and peer anomalies for the same entity, model, and metric into one item with combined references', () => {
        const baseline = makeRecord({
            id: 'base-1',
            source: 'baseline',
            provider: 'official',
            model: 'gpt-6.2-astra',
            modelDisplayName: 'GPT-6.2-Astra',
            think: 'medium',
            score: 96.9,
            costPerRound: 0.1
        });
        const peers = [1, 2, 3, 4].map(i =>
            makeRecord({
                id: `peer-${i}`,
                provider: 'codex',
                account: `ok-${i}@example.com`,
                accountEvidence: 'gateway_account_binding',
                model: 'gpt-6.2-astra',
                modelDisplayName: 'GPT-6.2-Astra',
                think: 'medium',
                score: 95.4,
                costPerRound: 0.11
            })
        );
        const bad = makeRecord({
            id: 'bad-acc',
            provider: 'codex',
            account: 'bad@example.com',
            accountEvidence: 'gateway_account_binding',
            model: 'gpt-6.2-astra',
            modelDisplayName: 'GPT-6.2-Astra',
            think: 'medium',
            score: 54.2,
            costPerRound: 0.11
        });

        const res = analyzeAnomalies([...peers, bad], { baselinePool: [baseline, ...peers, bad] });
        const accGroup = res.groups.find(g => g.kind === 'account' && g.accountRaw === 'bad@example.com');
        expect(accGroup).toBeDefined();
        expect(accGroup.items).toHaveLength(1);
        expect(accGroup.metrics.score).toBe(1);
        expect(accGroup.items[0].refContext).toBe('基线');
        expect(accGroup.items[0].comparisons).toHaveLength(2);
        expect(accGroup.items[0].comparisons.map(c => c.refContext)).toEqual(['基线', '同渠道 4 账号']);
        expect(accGroup.items[0].referenceIds).toEqual(expect.arrayContaining(['base-1', 'peer-1', 'peer-2', 'peer-3', 'peer-4']));
    });

    test('detects cost inflation from known lower bounds with explicit ≥ annotation while never using lower bounds as references', () => {
        const baseline = makeRecord({
            id: 'base-neon-m',
            source: 'baseline',
            provider: 'agy-cli',
            model: 'agy-cli/gemini-4-neon',
            modelDisplayName: 'Gemini 4 Neon',
            think: 'medium',
            score: 97.22,
            costPerRound: 2.2139
        });
        const incompleteRun = makeRecord({
            id: 'run-neon-m',
            provider: 'agy-cli',
            model: 'agy-cli/gemini-4-neon',
            modelDisplayName: 'Gemini 4 Neon',
            think: 'medium',
            score: 94.44,
            costPerRound: null,
            costLowerBoundPerRound: 3.2912,
            exclusionReason: '累计估算费用不完整：1 次请求尝试未返回用量（多为超时或上游错误）'
        });

        const res = analyzeAnomalies([baseline, incompleteRun], { baselinePool: [baseline, incompleteRun] });
        expect(res.baselinePairs).toBe(1);
        const costItem = res.groups[0].items.find(i => i.metric === 'cost');
        expect(costItem).toBeDefined();
        expect(costItem.severity).toBe('high');
        expect(costItem.valueText).toBe('≥$3.29');
        expect(costItem.deltaText).toBe('≥+49%');
        expect(costItem.refContext).toContain('用量下限');
        expect(costItem.detailLabel).toContain('用量不完整');
        expect(costItem.detailLabel).toContain('误差带');

        // A baseline or peer with only lower-bound cost must never flag a complete run as inflated
        const incompleteBaseline = makeRecord({
            id: 'base-incomplete',
            source: 'baseline',
            provider: 'official',
            model: 'm-lb-ref',
            modelDisplayName: 'Model LB Ref',
            think: 'high',
            score: 95,
            costPerRound: null,
            costLowerBoundPerRound: 1.0
        });
        const normalRun = makeRecord({
            id: 'run-normal',
            provider: 'chan-x',
            model: 'm-lb-ref',
            modelDisplayName: 'Model LB Ref',
            think: 'high',
            score: 95,
            costPerRound: 2.0
        });
        const noFalsePos = analyzeAnomalies([normalRun], { baselinePool: [incompleteBaseline, normalRun] });
        expect(noFalsePos.findings).toHaveLength(0);

        const lbPeer = makeRecord({
            id: 'peer-lb',
            provider: 'chan-lb',
            model: 'm-lb-peer',
            modelDisplayName: 'Model LB Peer',
            think: 'high',
            score: 95,
            costPerRound: null,
            costLowerBoundPerRound: 1.0
        });
        const completePeer = makeRecord({
            id: 'peer-full',
            provider: 'chan-full',
            model: 'm-lb-peer',
            modelDisplayName: 'Model LB Peer',
            think: 'high',
            score: 95,
            costPerRound: 3.0
        });
        expect(analyzeAnomalies([lbPeer, completePeer]).findings).toHaveLength(0);
    });

    test('analyzes completed unpriced runs on score while excluding failed runs', () => {
        const baseline = makeRecord({
            id: 'base-unpriced',
            source: 'baseline',
            provider: 'official',
            model: 'free-model',
            modelDisplayName: 'Free Model',
            think: 'high',
            score: 92,
            costPerRound: null,
            unpriced: true,
            exclusionReason: '累计估算费用未知：目录未提供单价'
        });
        const unpricedRun = makeRecord({
            id: 'run-unpriced',
            provider: 'proxy-free',
            model: 'free-model',
            modelDisplayName: 'Free Model',
            think: 'high',
            score: 80,
            costPerRound: null,
            unpriced: true,
            exclusionReason: '累计估算费用未知：目录未提供单价'
        });
        const failedRun = makeRecord({
            id: 'run-failed',
            status: 'failed',
            provider: 'proxy-failed',
            model: 'free-model',
            modelDisplayName: 'Free Model',
            think: 'high',
            score: 40,
            costPerRound: null,
            costLowerBoundPerRound: 5,
            exclusionReason: '存在未完成或失败样本'
        });

        const res = analyzeAnomalies([unpricedRun, failedRun], { baselinePool: [baseline, unpricedRun, failedRun] });
        expect(res.baselinePairs).toBe(1);
        expect(res.groups).toHaveLength(1);
        expect(res.groups[0].providerLabel).toBe('proxy-free');
        expect(res.groups[0].metrics).toEqual({ score: 1, cost: 0, duration: 0 });
    });

    test('calibrates error ranges from multi-round history to catch real shifts while suppressing noisy-band false positives', () => {
        const makeTasksFromTaskScores = (perTaskScores, perTaskCosts) =>
            perTaskScores.map((roundScores, taskIdx) => ({
                task_id: `T${taskIdx + 1}`,
                samples: roundScores.map((content_score, rIdx) => ({
                    round: rIdx + 1,
                    status: 'completed',
                    content_score,
                    estimated_cost_usd: perTaskCosts[taskIdx][rIdx],
                    elapsed_seconds: 100
                }))
            }));
        const stableCosts = costPerRound =>
            Array.from({ length: 12 }, () => {
                const c = costPerRound / 12;
                return [c * 0.96, c, c * 1.04];
            });

        // History pool: 6 multi-round clean runs calibrating realistic ~4-point mid-band SE and ~5% cost relSE
        const historyNoiseRuns = Array.from({ length: 6 }, (_, idx) => {
            const perTask = Array.from({ length: 12 }, (__, t) => (t < 6 ? [1, 1, 1] : t < 10 ? [1, 0, 1] : [0, 0, 0]));
            return makeRecord({
                id: `hist-cal-${idx}`,
                provider: 'cal-provider',
                model: `cal-m-${idx}`,
                modelDisplayName: `Cal ${idx}`,
                score: ((6 * 3 + 4 * 2) / 36) * 100,
                costPerRound: 1.0,
                tasks: makeTasksFromTaskScores(perTask, stableCosts(1.0)),
                created_at: `2026-11-2${idx}T10:00:00Z`
            });
        });

        // 1) High-stability ceiling baseline (100.0, 0 within-run SE) vs -5.56 drop & +28% cost => both flagged
        const perfectTasks = Array.from({ length: 12 }, () => [1, 1, 1]);
        const neonDropTasks = Array.from({ length: 12 }, (_, t) => (t === 0 ? [1, 0, 0] : [1, 1, 1]));
        const bNeonH = makeRecord({
            id: 'b-nh',
            source: 'baseline',
            provider: 'agy-cli',
            model: 'agy-cli/gemini-4-neon',
            modelDisplayName: 'Gemini 4 Neon',
            think: 'high',
            score: 100,
            costPerRound: 3.5316,
            tasks: makeTasksFromTaskScores(perfectTasks, stableCosts(3.5316)),
            created_at: '2026-11-27T11:16:00Z'
        });
        const rNeonH = makeRecord({
            id: 'r-nh',
            provider: 'agy-cli',
            model: 'agy-cli/gemini-4-neon',
            modelDisplayName: 'Gemini 4 Neon',
            think: 'high',
            score: 94.44,
            costPerRound: 4.5083,
            tasks: makeTasksFromTaskScores(neonDropTasks, stableCosts(4.5083)),
            created_at: '2026-12-02T08:50:00Z'
        });

        // 2) Noisy mid-band baseline (75.0, high per-task 0/1 variance) vs -6.0 drop & +5% cost => stays clean
        const noisyTasksBase = Array.from({ length: 12 }, (_, t) => (t < 6 ? [1, 0, 1] : t < 11 ? [1, 1, 0] : [1, 1, 1]));
        const noisyTasksRun = Array.from({ length: 12 }, (_, t) => (t < 7 ? [1, 0, 1] : t < 11 ? [1, 0, 1] : [1, 1, 0]));
        const bNoisy = makeRecord({
            id: 'b-noisy',
            source: 'baseline',
            provider: 'official',
            model: 'noisy-model',
            modelDisplayName: 'Noisy Model',
            think: 'medium',
            score: 75,
            costPerRound: 0.6,
            tasks: makeTasksFromTaskScores(noisyTasksBase, stableCosts(0.6)),
            created_at: '2026-11-27T11:16:00Z'
        });
        const rNoisy = makeRecord({
            id: 'r-noisy',
            provider: 'steady-ch',
            model: 'noisy-model',
            modelDisplayName: 'Noisy Model',
            think: 'medium',
            score: 69,
            costPerRound: 0.63,
            tasks: makeTasksFromTaskScores(noisyTasksRun, stableCosts(0.63)),
            created_at: '2026-12-02T08:50:00Z'
        });

        // 3) Candidate with erratic degradation (large own variance) must still be caught under H0 variance cap
        const bStable = makeRecord({
            id: 'b-stable',
            source: 'baseline',
            provider: 'official',
            model: 'stable-model',
            modelDisplayName: 'Stable Model',
            think: 'high',
            score: 91.67,
            costPerRound: 1.0,
            tasks: makeTasksFromTaskScores(
                Array.from({ length: 12 }, (_, t) => (t === 0 ? [0, 0, 0] : [1, 1, 1])),
                stableCosts(1.0)
            ),
            created_at: '2026-11-27T11:16:00Z'
        });
        const rErraticDrop = makeRecord({
            id: 'r-erratic',
            provider: 'degraded-ch',
            model: 'stable-model',
            modelDisplayName: 'Stable Model',
            think: 'high',
            score: 78.83,
            costPerRound: 1.02,
            tasks: makeTasksFromTaskScores(
                Array.from({ length: 12 }, (_, t) => (t < 5 ? [1, 0, 1] : [1, 1, 1])),
                stableCosts(1.02)
            ),
            created_at: '2026-12-02T08:50:00Z'
        });

        const pool = [...historyNoiseRuns, bNeonH, rNeonH, bNoisy, rNoisy, bStable, rErraticDrop];
        const res = analyzeAnomalies([rNeonH, rNoisy, rErraticDrop], { historyPool: pool });

        expect(res.errorModel).not.toBeNull();
        expect(res.errorModel.multiRoundCount).toBeGreaterThanOrEqual(6);

        const agyGroup = res.groups.find(g => g.providerLabel === 'agy-cli');
        expect(agyGroup).toBeDefined();
        expect(agyGroup.metrics).toEqual({ score: 1, cost: 1, duration: 0 });
        expect(agyGroup.items.find(i => i.metric === 'score').detailLabel).toContain('误差带');
        expect(agyGroup.items.find(i => i.metric === 'cost').detailLabel).toContain('σ');

        expect(res.groups.find(g => g.providerLabel === 'steady-ch')).toBeUndefined();

        const degGroup = res.groups.find(g => g.providerLabel === 'degraded-ch');
        expect(degGroup).toBeDefined();
        expect(degGroup.metrics.score).toBe(1);
    });

    test('uses earlier history as reference when no baseline exists and aggregates consistent multi-config drift', () => {
        const makeUniformTasks = (score, costPerRound) =>
            Array.from({ length: 12 }, (_, t) => ({
                task_id: `T${t + 1}`,
                samples: [1, 2, 3].map(round => ({
                    round,
                    status: 'completed',
                    content_score: score / 100,
                    estimated_cost_usd: (costPerRound / 12) * (round === 1 ? 0.97 : round === 3 ? 1.03 : 1),
                    elapsed_seconds: 60
                }))
            }));

        // 3 earlier clean runs for model-a (no official baseline) -> latest drops -9 pts & +35% cost
        const histA = [
            makeRecord({
                id: 'ha-1',
                provider: 'hist-chan',
                model: 'model-a',
                modelDisplayName: 'Model A',
                score: 94,
                costPerRound: 1.0,
                tasks: makeUniformTasks(94, 1.0),
                created_at: '2026-11-20T10:00:00Z'
            }),
            makeRecord({
                id: 'ha-2',
                provider: 'hist-chan',
                model: 'model-a',
                modelDisplayName: 'Model A',
                score: 95,
                costPerRound: 1.02,
                tasks: makeUniformTasks(95, 1.02),
                created_at: '2026-11-22T10:00:00Z'
            }),
            makeRecord({
                id: 'ha-3',
                provider: 'hist-chan',
                model: 'model-a',
                modelDisplayName: 'Model A',
                score: 94.5,
                costPerRound: 0.99,
                tasks: makeUniformTasks(94.5, 0.99),
                created_at: '2026-11-24T10:00:00Z'
            })
        ];
        const latestA = makeRecord({
            id: 'la-1',
            provider: 'hist-chan',
            model: 'model-a',
            modelDisplayName: 'Model A',
            score: 85.5,
            costPerRound: 1.35,
            tasks: makeUniformTasks(85.5, 1.35),
            created_at: '2026-11-28T10:00:00Z'
        });

        // Stable model-b with minor repeat variance -> must stay clean
        const histB = makeRecord({
            id: 'hb-1',
            provider: 'steady-hist',
            model: 'model-b',
            modelDisplayName: 'Model B',
            score: 82,
            costPerRound: 0.5,
            tasks: makeUniformTasks(82, 0.5),
            created_at: '2026-11-20T10:00:00Z'
        });
        const latestB = makeRecord({
            id: 'lb-1',
            provider: 'steady-hist',
            model: 'model-b',
            modelDisplayName: 'Model B',
            score: 80,
            costPerRound: 0.53,
            tasks: makeUniformTasks(80, 0.53),
            created_at: '2026-11-28T10:00:00Z'
        });

        const dupOfHa1 = makeRecord({
            id: 'ha-1-dup',
            run_id: 'run-ha-1',
            target_id: 'target-ha-1',
            provider: 'hist-chan',
            model: 'model-a',
            modelDisplayName: 'Model A',
            score: 94,
            costPerRound: 1.0,
            tasks: makeUniformTasks(94, 1.0),
            created_at: '2026-11-20T10:00:00Z'
        });
        const otherBankNoise = [1, 2, 3, 4].map(i =>
            makeRecord({
                id: `b1-noise-${i}`,
                bank_version: '1.0',
                provider: `b1-ch-${i}`,
                model: `b1-m-${i}`,
                modelDisplayName: `B1 M${i}`,
                score: 50,
                costPerRound: 1.0,
                tasks: Array.from({ length: 12 }, (_, t) => ({
                    task_id: `t${t + 1}`,
                    samples: [0, 1, 0].map((v, r) => ({
                        round: r + 1,
                        status: 'completed',
                        content_score: v,
                        estimated_cost_usd: (1 / 12) * (r === 1 ? 1.5 : 0.75),
                        elapsed_seconds: 10
                    }))
                }))
            })
        );

        const histRes = analyzeAnomalies([latestA, latestB], {
            historyPool: [...histA, dupOfHa1, latestA, histB, latestB, ...otherBankNoise]
        });
        const isolatedRes = analyzeAnomalies([latestA, latestB], {
            historyPool: [...histA, latestA, histB, latestB]
        });
        expect(histRes.errorModel).toEqual(isolatedRes.errorModel);
        expect(histRes.historyPairs).toBe(2);
        expect(histRes.groups).toHaveLength(1);
        expect(histRes.groups[0].providerLabel).toBe('hist-chan');
        expect(histRes.groups[0].metrics).toEqual({ score: 1, cost: 1, duration: 0 });
        expect(histRes.groups[0].items[0].refContext).toBe('历史 3 次');
        expect(histRes.groups[0].items[0].referenceIds).toHaveLength(3);
        expect(isolatedRes.groups[0].items[0].referenceIds).toEqual(['ha-3', 'ha-2', 'ha-1']);

        // Consistent moderate multi-config score drift against baseline (-4.0, -3.5, -3.0) triggers Stouffer drift item
        const driftBases = ['d1', 'd2', 'd3'].map(m =>
            makeRecord({
                id: `b-${m}`,
                source: 'baseline',
                provider: 'official',
                model: m,
                modelDisplayName: m.toUpperCase(),
                score: 96,
                costPerRound: 1.0,
                tasks: makeUniformTasks(96, 1.0)
            })
        );
        const driftRuns = [
            ['d1', 92.0],
            ['d2', 92.5],
            ['d3', 93.0]
        ].map(([m, sc]) =>
            makeRecord({
                id: `r-${m}`,
                provider: 'drift-chan',
                model: String(m),
                modelDisplayName: String(m).toUpperCase(),
                score: Number(sc),
                costPerRound: 1.02,
                tasks: makeUniformTasks(Number(sc), 1.02)
            })
        );
        const driftRes = analyzeAnomalies(driftRuns, { baselinePool: [...driftBases, ...driftRuns] });
        expect(driftRes.groups).toHaveLength(1);
        const driftItem = driftRes.groups[0].items.find(i => i.metric === 'score');
        expect(driftItem.method).toBe('baseline_drift');
        expect(driftItem.recordIds).toEqual(['r-d1', 'r-d2', 'r-d3']);
        expect(driftItem.searchText).toContain('D1');

        // Mixed up/down variance stays clean
        const mixedRuns = [
            ['d1', 92.5],
            ['d2', 98.5],
            ['d3', 93.0]
        ].map(([m, sc]) =>
            makeRecord({
                id: `rm-${m}`,
                provider: 'mixed-chan',
                model: String(m),
                modelDisplayName: String(m).toUpperCase(),
                score: Number(sc),
                costPerRound: 1.03,
                tasks: makeUniformTasks(Number(sc), 1.03)
            })
        );
        expect(analyzeAnomalies(mixedRuns, { baselinePool: [...driftBases, ...mixedRuns] }).findings).toHaveLength(0);
    });

    test('requires matching execution protocol for history references and repeat-pair calibration', () => {
        const makeUniformTasks = (score, costPerRound) =>
            Array.from({ length: 12 }, (_, t) => ({
                task_id: `t${t + 1}`,
                samples: [1, 2, 3].map(round => ({
                    round,
                    status: 'completed',
                    content_score: score / 100,
                    estimated_cost_usd: (costPerRound / 12) * (round === 1 ? 0.98 : round === 3 ? 1.02 : 1),
                    elapsed_seconds: 10
                }))
            }));

        const olderCapped = makeRecord({
            id: 'older-capped',
            provider: 'hist-proto',
            model: 'proto-model',
            modelDisplayName: 'Proto Model',
            score: 96,
            costPerRound: 0.8,
            assessment_protocol_sha256: 'proto-capped',
            tasks: makeUniformTasks(96, 0.8),
            created_at: '2026-11-20T10:00:00Z'
        });
        const olderUnknown = makeRecord({
            id: 'older-unknown',
            provider: 'hist-proto',
            model: 'proto-model',
            modelDisplayName: 'Proto Model',
            score: 96,
            costPerRound: 0.8,
            assessment_protocol_sha256: null,
            tasks: makeUniformTasks(96, 0.8),
            created_at: '2026-11-22T10:00:00Z'
        });
        const newerUncapped = makeRecord({
            id: 'newer-uncapped',
            provider: 'hist-proto',
            model: 'proto-model',
            modelDisplayName: 'Proto Model',
            score: 82,
            costPerRound: 1.8,
            assessment_protocol_sha256: 'proto-uncapped',
            tasks: makeUniformTasks(82, 1.8),
            created_at: '2026-11-28T10:00:00Z'
        });

        // Different or missing assessment_protocol_sha256 must never become history references or repeat pairs.
        const incompatibleRes = analyzeAnomalies([newerUncapped], {
            historyPool: [olderCapped, olderUnknown, newerUncapped]
        });
        expect(incompatibleRes.historyPairs).toBe(0);
        expect(incompatibleRes.errorModel.repeatPairCount).toBe(0);
        expect(incompatibleRes.findings).toHaveLength(0);

        // A candidate with unknown protocol also cannot match earlier history.
        const unknownCand = makeRecord({
            id: 'unknown-cand',
            provider: 'hist-proto',
            model: 'proto-model',
            modelDisplayName: 'Proto Model',
            score: 70,
            costPerRound: 2.0,
            assessment_protocol_sha256: null,
            tasks: makeUniformTasks(70, 2.0),
            created_at: '2026-11-29T10:00:00Z'
        });
        const unknownCandRes = analyzeAnomalies([unknownCand], {
            historyPool: [olderCapped, olderUnknown, unknownCand]
        });
        expect(unknownCandRes.historyPairs).toBe(0);
        expect(unknownCandRes.findings).toHaveLength(0);

        // Same protocol matches cleanly and excludes incompatible older runs.
        const olderUncapped = makeRecord({
            id: 'older-uncapped',
            provider: 'hist-proto',
            model: 'proto-model',
            modelDisplayName: 'Proto Model',
            score: 95,
            costPerRound: 1.0,
            assessment_protocol_sha256: 'proto-uncapped',
            tasks: makeUniformTasks(95, 1.0),
            created_at: '2026-11-24T10:00:00Z'
        });
        const compatibleRes = analyzeAnomalies([newerUncapped], {
            historyPool: [olderCapped, olderUnknown, olderUncapped, newerUncapped]
        });
        expect(compatibleRes.historyPairs).toBe(1);
        expect(compatibleRes.errorModel.repeatPairCount).toBe(1);
        expect(compatibleRes.groups).toHaveLength(1);
        expect(compatibleRes.groups[0].items[0].referenceIds).toEqual(['older-uncapped']);
    });

    test('excludes post-submission SampleTimeout runs from error calibration and history references', () => {
        const makeTasks = (score, costPerRound, endedAfter = null) =>
            Array.from({ length: 12 }, (_, t) => ({
                task_id: `t${t + 1}`,
                samples: [1, 2, 3].map(round => ({
                    round,
                    status: 'completed',
                    content_score: score / 100,
                    estimated_cost_usd: costPerRound / 12,
                    elapsed_seconds: 10,
                    ended_after_submission: t === 0 && round === 1 ? endedAfter : null
                }))
            }));

        const postTimeoutViaSampleAnomalies = makeRecord({
            id: 'hist-post-timeout-1',
            provider: 'timeout-hist',
            model: 'tm-model',
            modelDisplayName: 'TM Model',
            score: 96,
            costPerRound: 1.0,
            sampleAnomalies: {
                timedOut: 0,
                endedAfterTimeout: 1,
                endedAfterNonModel: 0,
                endedAfterSubmission: 1,
                noSubmission: 0
            },
            tasks: makeTasks(96, 1.0, 'SampleTimeout'),
            created_at: '2026-11-20T10:00:00Z'
        });
        const postTimeoutRawOnly = makeRecord({
            id: 'hist-post-timeout-2',
            provider: 'timeout-hist',
            model: 'tm-model',
            modelDisplayName: 'TM Model',
            score: 95,
            costPerRound: 1.0,
            sampleAnomalies: null,
            tasks: makeTasks(95, 1.0, 'SampleTimeout'),
            created_at: '2026-11-22T10:00:00Z'
        });
        const latestClean = makeRecord({
            id: 'latest-clean',
            provider: 'timeout-hist',
            model: 'tm-model',
            modelDisplayName: 'TM Model',
            score: 80,
            costPerRound: 1.6,
            sampleAnomalies: {
                timedOut: 0,
                endedAfterTimeout: 0,
                endedAfterNonModel: 0,
                endedAfterSubmission: 0,
                noSubmission: 0
            },
            tasks: makeTasks(80, 1.6, null),
            created_at: '2026-11-28T10:00:00Z'
        });

        const res = analyzeAnomalies([latestClean], {
            historyPool: [postTimeoutViaSampleAnomalies, postTimeoutRawOnly, latestClean]
        });
        expect(res.historyPairs).toBe(0);
        expect(res.errorModel.multiRoundCount).toBe(1);
        expect(res.errorModel.repeatPairCount).toBe(0);
        expect(res.findings).toHaveLength(0);
    });

    test('compares a timed-out completed run against clean earlier history via real projection without polluting the reference pool', () => {
        const bank = load_assessment_bank('2.0');
        const cards = bank.tasks.map(assessment_task_snapshot);
        const sources = capture_assessment_sources(bank).hashes;
        const { tasks: _tasks, ...bankSnapshot } = bank;
        const config = { max_output_tokens: null, max_turns: null, max_tool_calls: null, timeout: 600 };
        const target = {
            id: 'target-1',
            provider_id: 'timeout-chan',
            provider_evidence: 'gateway_catalog',
            account_ref: 'gateway-default',
            account_evidence: 'gateway_binding',
            route_id: 'timeout-chan/model-x',
            model: 'timeout-chan/model-x',
            model_display_name: 'Model X',
            thinking: 'high'
        };
        const buildRun = ({ id, created_at, score, timedOutAll = false }) => {
            const samples = [];
            for (let round = 1; round <= 3; round++) {
                for (const card of cards) {
                    const { execution_protocol, assessment_protocol_sha256 } = assessment_sample_protocol(card, 'high', config, true);
                    samples.push({
                        sample_id: `${id}-${card.id}-${round}`,
                        run_id: id,
                        target_id: target.id,
                        route_id: target.route_id,
                        account_ref: target.account_ref,
                        task: card.id,
                        round,
                        model: target.model,
                        thinking: target.thinking,
                        status: timedOutAll ? 'timeout' : 'completed',
                        ok: !timedOutAll,
                        runner_error: timedOutAll ? 'SampleTimeout' : null,
                        elapsed_seconds: timedOutAll ? 600 : 12,
                        usage: { input_tokens: 1000, output_tokens: 500 },
                        estimated_uncached_cost_usd: 0.05,
                        execution_protocol,
                        execution_protocol_sha256: execution_protocol_hash(execution_protocol),
                        assessment_protocol_sha256,
                        grade: timedOutAll
                            ? { content_score: 0, instruction_checks: { submitted_via_tool: false }, outcome: 'timeout' }
                            : { content_score: score, instruction_checks: { submitted_via_tool: true }, outcome: 'exact' }
                    });
                }
            }
            return {
                id,
                status: 'completed',
                created_at,
                plan: {
                    bank_version: '2.0',
                    bank_scope: 'whole',
                    bank_snapshot: bankSnapshot,
                    task_ids: bank.task_ids,
                    task_snapshots: cards,
                    source_sha256: sources,
                    targets: [target],
                    rounds: 3,
                    limits: config
                },
                samples
            };
        };

        const earlierCleanRun = buildRun({ id: 'run-clean-earlier', created_at: '2026-11-20T10:00:00Z', score: 0.9 });
        const timedOutCandidateRun = buildRun({
            id: 'run-timeout-latest',
            created_at: '2026-11-25T10:00:00Z',
            score: 0,
            timedOutAll: true
        });
        const laterCleanRun = buildRun({ id: 'run-clean-later', created_at: '2026-11-28T10:00:00Z', score: 0.9 });

        const projected = [
            ...project_run_observations(earlierCleanRun),
            ...project_run_observations(timedOutCandidateRun),
            ...project_run_observations(laterCleanRun)
        ];
        expect(projected[0].baseline_eligible).toBe(true);
        expect(projected[1].baseline_eligible).toBe(false);
        expect(projected[1].assessment_protocol_sha256).toBe(projected[0].assessment_protocol_sha256);

        const mapped = observationPickerRecords(projected).map(r => ({
            ...r,
            ...assessmentChartMetric(r.original, bank.task_ids, 'cost', '2.0'),
            sampleAnomalies: observationSampleAnomalies(r.original)
        }));
        const [earlierRec, timedOutRec, laterRec] = mapped;

        // Timed-out candidate compares against the clean earlier run and reports the drop from 90 to 0.
        const candidateRes = analyzeAnomalies([timedOutRec], { historyPool: [earlierRec, timedOutRec] });
        expect(candidateRes.historyPairs).toBe(1);
        expect(candidateRes.errorModel.multiRoundCount).toBe(1);
        expect(candidateRes.errorModel.repeatPairCount).toBe(0);
        expect(candidateRes.groups).toHaveLength(1);
        expect(candidateRes.groups[0].metrics.score).toBe(1);
        expect(candidateRes.groups[0].items[0].referenceIds).toEqual([earlierRec.id]);

        // Later clean run must never use the timed-out run as a historical reference.
        const laterRes = analyzeAnomalies([laterRec], { historyPool: [timedOutRec, laterRec] });
        expect(laterRes.historyPairs).toBe(0);
        expect(laterRes.findings).toHaveLength(0);
    });
});
