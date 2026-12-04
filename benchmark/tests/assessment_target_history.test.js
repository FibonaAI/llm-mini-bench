import { expect, test } from 'bun:test';
import {
    buildTargetHistoryIndex,
    compactTime,
    describeTargetHistory,
    mergeTargetHistory,
    runOutcome,
    targetHistoryKey
} from '../web/target-history.js';

const target = (id, route_id, thinking) => ({ id, route_id, thinking, model: 'm' });
const run = (id, created_at, status, extra = {}) => ({
    id,
    status,
    created_at,
    bank_version: '2.0',
    targets: [target('target-1', 'route-a', 'high')],
    sample_status_counts: status === 'completed' ? { completed: 36 } : {},
    result_quality: {},
    metrics: { mean_score: 0.75, score_complete: true },
    ...extra
});

test('indexes runs by exact route and Thinking within the active bank only', () => {
    const runs = [
        run('r1', '2026-11-01T10:00:00Z', 'completed', {
            baseline_targets: [{ target_id: 'target-1', baseline_eligible: true, baseline_id: 'b'.repeat(64) }]
        }),
        run('r2', '2026-11-05T10:00:00Z', 'failed', { sample_status_counts: { completed: 3, failed: 33 } }),
        run('r3', '2026-11-09T10:00:00Z', 'completed', { bank_version: '1.0' }),
        run('r4', '2026-11-10T10:00:00Z', 'completed', { targets: [target('target-1', 'route-a', 'low')] })
    ];
    const index = buildTargetHistoryIndex(runs, '2.0');
    const high = index.get(targetHistoryKey('route-a', 'high'));
    expect(high.runCount).toBe(2);
    expect(high.last.runId).toBe('r2');
    expect(high.last.label).toBe('部分失败');
    expect(high.lastClean.runId).toBe('r1');
    expect(high.baseline.runId).toBe('r1');
    expect(index.get(targetHistoryKey('route-a', 'low')).runCount).toBe(1);
    expect(index.has(targetHistoryKey('route-a', 'medium'))).toBe(false);
    expect(buildTargetHistoryIndex(runs, null).size).toBe(0);
});

test('never infers a Thinking level for targets without one', () => {
    const index = buildTargetHistoryIndex(
        [run('r1', '2026-11-01T10:00:00Z', 'completed', { targets: [{ id: 't', route_id: 'route-a' }] })],
        '2.0'
    );
    expect(index.size).toBe(0);
});

test('classifies completed outcomes with the three anomaly categories', () => {
    expect(runOutcome(run('r', '', 'completed')).tone).toBe('completed');
    const timeout = runOutcome(run('r', '', 'completed', { sample_status_counts: { completed: 30, timeout: 2 } }));
    expect([timeout.tone, timeout.notes]).toEqual(['timeout', ['2 超时']]);
    expect(timeout.clean).toBe(false);
    const model = runOutcome(run('r', '', 'completed', { result_quality: { model_anomaly_samples: 1 } }));
    expect([model.tone, model.notes]).toEqual(['model', ['1 未提交']]);
    expect(runOutcome(run('r', '', 'completed', { metrics: { mean_score: 0.5, score_complete: false } })).meanScore).toBeNull();
    expect(runOutcome(run('r', '', 'running')).tone).toBe('running');
});

test('merged chips mark baselines only when every leaf has one', () => {
    const index = buildTargetHistoryIndex(
        [
            run('r1', '2026-11-01T10:00:00Z', 'completed', {
                baseline_targets: [{ target_id: 'target-1', baseline_id: 'b'.repeat(64) }]
            }),
            run('r2', '2026-11-02T10:00:00Z', 'completed', { targets: [target('target-1', 'route-b', 'high')] })
        ],
        '2.0'
    );
    const merged = mergeTargetHistory([index.get(targetHistoryKey('route-a', 'high')), index.get(targetHistoryKey('route-b', 'high'))]);
    expect(merged.runCount).toBe(2);
    expect(merged.last.runId).toBe('r2');
    expect(describeTargetHistory(merged).baseline).toBe(false);
    expect(describeTargetHistory(merged).title).toContain('部分目标有基线');
    expect(mergeTargetHistory([undefined, undefined])).toBeNull();
    // One run leaf plus one never-run leaf: the baseline marker must not show.
    const partial = mergeTargetHistory([index.get(targetHistoryKey('route-a', 'high')), undefined]);
    expect(partial.runCount).toBe(1);
    expect(describeTargetHistory(partial).baseline).toBe(false);
    expect(describeTargetHistory(mergeTargetHistory([index.get(targetHistoryKey('route-a', 'high'))])).baseline).toBe(true);
});

test('describes never-run and recorded targets without imputing missing values', () => {
    expect(describeTargetHistory(null, { bankVersion: '2.0' })).toMatchObject({ tone: null, baseline: false, lastRunId: null });
    const index = buildTargetHistoryIndex([run('r1', '2026-11-01T10:00:00Z', 'completed')], '2.0');
    const info = describeTargetHistory(index.get(targetHistoryKey('route-a', 'high')), {
        bankVersion: '2.0',
        formatDate: value => `D(${value})`,
        now: new Date('2026-12-03T00:00:00Z')
    });
    expect(info.tone).toBe('completed');
    expect(info.lastRunId).toBe('r1');
    expect(info.title).toContain('暂无基线');
    expect(info.title).toContain('均分 0.75');
    expect(info.short).toContain('共 1 次');
    expect(compactTime('bad')).toBe('时间未记录');
    expect(compactTime('2024-01-02T03:04:05Z', new Date('2026-12-03T00:00:00Z'))).toBe('2024-01-02');
});
