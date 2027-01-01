import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { pipelineService } from '@/core/services/PipelineService';
import { useAppStore } from '@/core/services/store';
import { Button } from '@/presentation/components/ui/button';
import { Navbar } from '@/presentation/modules/Layout/Navbar';

export function PipelineOutputDashboard() {
    const [params, setParams] = useSearchParams();
    const viewer = useAppStore((state) => state.user?.id ?? '');
    const vi = useAppStore((state) => state.lang === 'vi');
    const tr = (vietnamese: string, english: string) => (vi ? vietnamese : english);
    const datasetId = params.get('dataset') ?? '';
    const revision = Number(params.get('revision'));
    const pipelineId = params.get('pipeline');
    const requestedOffset = Number(params.get('offset'));
    const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 && requestedOffset <= 100_000
        ? requestedOffset
        : 0;
    const limit = 25;
    const enabled = Boolean(viewer && datasetId && Number.isSafeInteger(revision) && revision > 0);
    const result = useQuery({
        queryKey: ['pipelines', viewer, 'dashboard', datasetId, revision, offset],
        queryFn: () => pipelineService.publishedRows(datasetId, revision, offset, limit),
        enabled,
        retry: false,
    });
    const page = result.data;
    const navigation = pipelineId
        ? '/pipelines?view=saved&pipeline=' + encodeURIComponent(pipelineId)
        : '/pipelines?view=saved';
    const locale = vi ? 'vi-VN' : 'en-US';
    const number = new Intl.NumberFormat(locale);

    function changeOffset(nextOffset: number) {
        setParams((previous) => {
            const next = new URLSearchParams(previous);
            if (nextOffset) next.set('offset', String(nextOffset));
            else next.delete('offset');
            return next;
        }, { replace: true });
    }

    return (
        <div className="min-h-dvh bg-background text-foreground">
            <Navbar />
            <main className="mx-auto max-w-6xl min-w-0 px-4 py-6 sm:px-8 sm:py-8">
                <Link to={navigation} className="inline-flex min-h-10 items-center gap-2 rounded-sm text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                    <ArrowLeft className="size-4" aria-hidden="true" />
                    {tr('Quay lại Pipelines', 'Back to Pipelines')}
                </Link>
                <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                        <h1 className="break-words text-2xl font-semibold tracking-tight">
                            {page?.name ?? tr('Dashboard kết quả pipeline', 'Pipeline output dashboard')}
                        </h1>
                        {page && (
                            <p className="mt-2 text-sm text-muted-foreground">
                                {tr('Phiên bản', 'Version')} {page.revision}
                                {' · '}
                                {tr('Đã công bố', 'Published')}{' '}
                                <time dateTime={page.publishedAt}>
                                    {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(page.publishedAt))}
                                </time>
                            </p>
                        )}
                    </div>
                    {page && (
                        <Button variant="outline" size="sm" onClick={() => void result.refetch()} disabled={result.isFetching}>
                            {tr('Làm mới', 'Refresh')}
                        </Button>
                    )}
                </div>
                {enabled && result.isPending && (
                    <p role="status" className="mt-6 text-sm">{tr('Đang tải kết quả…', 'Loading output…')}</p>
                )}
                {(!enabled || result.isError) && (
                    <div role="alert" className="mt-6 flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm">
                        {tr('Không mở được bản công bố.', 'The publication could not be opened.')}
                        {enabled && (
                            <Button variant="outline" size="sm" onClick={() => void result.refetch()} disabled={result.isFetching}>
                                {tr('Thử lại', 'Try again')}
                            </Button>
                        )}
                    </div>
                )}
                {page && (
                    <section className="mt-6 min-w-0 rounded-xl border" aria-labelledby="published-output-table">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                            <h2 id="published-output-table" className="font-semibold">{tr('Bảng đã công bố', 'Published table')}</h2>
                            <p className="text-sm text-muted-foreground tabular-nums" role="status">
                                {number.format(page.totalRows)} {tr('dòng', 'rows')}
                            </p>
                        </div>
                        {page.rows.length === 0 ? (
                            <p className="px-4 py-6 text-sm text-muted-foreground">{tr('Trang này không có dòng dữ liệu.', 'There are no rows on this page.')}</p>
                        ) : (
                            <div
                                className="max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-ring"
                                tabIndex={0}
                                role="region"
                                aria-labelledby="published-output-table"
                            >
                                <table className="w-full min-w-max text-left text-sm tabular-nums">
                                    <caption className="sr-only">{tr('Dữ liệu PostgreSQL đã công bố', 'Published PostgreSQL data')}</caption>
                                    <thead className="bg-muted/50">
                                        <tr>
                                            {page.columns.map((column) => (
                                                <th key={column.name} scope="col" className="min-w-28 px-4 py-3 font-medium">
                                                    {column.name}
                                                    <span className="ml-2 text-xs font-normal text-muted-foreground">{column.type}</span>
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {page.rows.map((row, rowIndex) => (
                                            <tr key={page.offset + rowIndex} className="border-t">
                                                {row.map((value, columnIndex) => (
                                                    <td key={page.columns[columnIndex].name} className="max-w-sm px-4 py-2 align-top">
                                                        {value === null || value === '' ? (
                                                            <span className="text-muted-foreground">{value === null ? 'NULL' : tr('Chuỗi rỗng', 'Empty string')}</span>
                                                        ) : (
                                                            <span className="whitespace-pre-wrap break-all">{value}{value.length >= page.cellTextLimit ? '…' : ''}</span>
                                                        )}
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
                            <span className="text-sm tabular-nums text-muted-foreground">
                                {page.rows.length ? `${number.format(page.offset + 1)}–${number.format(page.offset + page.rows.length)}` : '0'}
                                {' / '}{number.format(page.totalRows)}
                            </span>
                            <div className="flex flex-wrap gap-2">
                                <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => changeOffset(Math.max(0, offset - limit))}>
                                    <ChevronLeft className="size-4" aria-hidden="true" /> {tr('Trang trước', 'Previous')}
                                </Button>
                                <Button size="sm" variant="outline" disabled={offset + limit >= page.totalRows} onClick={() => changeOffset(offset + limit)}>
                                    {tr('Trang sau', 'Next')} <ChevronRight className="size-4" aria-hidden="true" />
                                </Button>
                            </div>
                        </div>
                    </section>
                )}
            </main>
        </div>
    );
}
