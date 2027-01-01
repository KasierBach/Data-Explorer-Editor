export const sampleOrders = [
    { id: 'DH-1001', date: '2026-12-01', channel: 'Website', total: 590000, cancelled: false },
    { id: 'DH-1002', date: '2026-12-01', channel: 'Cửa hàng', total: 830000, cancelled: false },
    { id: 'DH-1003', date: '2026-12-02', channel: 'Sàn TMĐT', total: 360000, cancelled: true },
    { id: 'DH-1004', date: '2026-12-02', channel: 'Website', total: 1250000, cancelled: false },
    { id: 'DH-1005', date: '2026-12-02', channel: 'Cửa hàng', total: 710000, cancelled: false },
    { id: 'DH-1006', date: '2026-12-03', channel: 'Website', total: 455000, cancelled: false },
    { id: 'DH-1007', date: '2026-12-03', channel: 'Sàn TMĐT', total: 950000, cancelled: false },
    { id: 'DH-1008', date: '2026-12-03', channel: 'Cửa hàng', total: 520000, cancelled: true },
    { id: 'DH-1009', date: '2026-12-04', channel: 'Cửa hàng', total: 1500000, cancelled: false },
    { id: 'DH-1010', date: '2026-12-04', channel: 'Website', total: 980000, cancelled: false },
    { id: 'DH-1011', date: '2026-12-05', channel: 'Sàn TMĐT', total: 1200000, cancelled: false },
    { id: 'DH-1012', date: '2026-12-05', channel: 'Website', total: 640000, cancelled: false },
];

export const stepNames = {
    source: { vi: 'Nguồn dữ liệu', en: 'Source data' },
    filter: { vi: 'Lọc đơn hàng', en: 'Filter orders' },
    group: { vi: 'Tổng hợp', en: 'Aggregate' },
    quality: { vi: 'Kiểm chất lượng', en: 'Quality check' },
    output: { vi: 'Bảng kết quả', en: 'Output table' },
} as const;

export type Step = keyof typeof stepNames;
export type GroupBy = 'date' | 'channel';

type Count = { count: number; unit: 'rows' | 'groups' };
type StepResult = { id: Step; input: Count | null; output: Count | null; elapsed: number | null; state: 'passed' | 'failed' | 'blocked' };

type Options = { excludeCancelled: boolean; groupBy: GroupBy; minRetained: number };

const rows = (count: number): Count => ({ count, unit: 'rows' });
const groupsCount = (count: number): Count => ({ count, unit: 'groups' });

export function processOrders(options: Options, now = () => 0) {
    const startedAt = now();
    const filtered: typeof sampleOrders = [];
    const rejected: typeof sampleOrders = [];
    for (const order of sampleOrders) {
        if (options.excludeCancelled && order.cancelled) rejected.push(order);
        else filtered.push(order);
    }
    const filteredAt = now();

    const sections = new Map<string, { count: number; total: number }>();
    for (const order of filtered) {
        const key = order[options.groupBy];
        const previous = sections.get(key) ?? { count: 0, total: 0 };
        sections.set(key, { count: previous.count + 1, total: previous.total + order.total });
    }
    const groups = Array.from(sections, ([key, values]) => ({ key, ...values }));
    const groupedAt = now();

    const retainedRevenue = filtered.reduce((total, order) => total + order.total, 0);
    const groupedOrders = groups.reduce((total, group) => total + group.count, 0);
    const groupedRevenue = groups.reduce((total, group) => total + group.total, 0);
    const checks = {
        retained: { expected: options.minRetained, actual: filtered.length, passed: filtered.length >= options.minRetained },
        count: { expected: filtered.length, actual: groupedOrders, passed: groupedOrders === filtered.length },
        revenue: { expected: retainedRevenue, actual: groupedRevenue, passed: groupedRevenue === retainedRevenue },
    };
    const passed = Object.values(checks).every(check => check.passed);
    const checkedAt = now();
    const output = passed ? groups : [];
    const finishedAt = now();
    const groupCount = groupsCount(groups.length);
    const steps: StepResult[] = [
        { id: 'source', input: null, output: rows(sampleOrders.length), elapsed: null, state: 'passed' },
        { id: 'filter', input: rows(sampleOrders.length), output: rows(filtered.length), elapsed: filteredAt - startedAt, state: 'passed' },
        { id: 'group', input: rows(filtered.length), output: groupCount, elapsed: groupedAt - filteredAt, state: 'passed' },
        { id: 'quality', input: groupCount, output: passed ? groupCount : null, elapsed: checkedAt - groupedAt, state: passed ? 'passed' : 'failed' },
        { id: 'output', input: passed ? groupCount : null, output: passed ? groupsCount(output.length) : null, elapsed: passed ? finishedAt - checkedAt : null, state: passed ? 'passed' : 'blocked' },
    ];

    return { filtered, rejected, groups, output, checks, passed, steps, elapsed: finishedAt - startedAt };
}

export type SampleRun = {
    id: number;
    time: Date;
    options: Options;
    result: ReturnType<typeof processOrders>;
};
