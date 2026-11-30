import { Database, FileText, ShieldAlert } from 'lucide-react';
import { DATABASE_CAPABILITIES, DOCS_FACTS } from '@/core/docs/docsFacts';
import { publicPath } from '@/core/seo/publicRoutes';
import { Callout, CodeBlock, CodeLine, DocPageLayout, DocSection, DocSubSection, Prose } from '../primitives';

export function SqliteConnectionSection({ lang }: { lang: 'vi' | 'en' }) {
    const t = lang === 'vi';
    const capability = DATABASE_CAPABILITIES.find(engine => engine.type === 'sqlite')!;
    return (
        <DocPageLayout title={t ? 'Kết nối SQLite' : 'SQLite Connections'} subtitle={t ? 'SQLite là file được mở ở server Data Explorer. Backend có strategy riêng, nhưng selector SQL hiện chưa đưa SQLite vào luồng sử dụng đầy đủ.' : 'SQLite is a file opened by the Data Explorer server. A backend strategy exists, but the SQL selector does not yet expose a complete SQLite workflow.'}>
            <div data-doc-facts="sql tls" className="space-y-8">
                <Callout type="warning"><p>{t ? 'Form Add Connection đánh dấu SQLite chưa có workspace. Bạn có thể kiểm tra và lưu cấu hình. Bộ chọn SQL hiện chưa mở kết nối SQLite.' : 'Add Connection marks SQLite as workspace unavailable. You can test and save the configuration. The SQL selector currently cannot open SQLite connections.'}</p></Callout>
                <DocSection title={t ? 'Đường dẫn nào được mở?' : 'Which path is opened?'} icon={<FileText className="w-5 h-5" />}>
                    <Prose><p>{t ? 'Dùng đường dẫn tuyệt đối do quản trị viên cấp trên máy hoặc container chạy server. Driver mở đường dẫn theo quyền của tiến trình server và hiện chưa có danh sách thư mục được phép riêng. Trình duyệt không tải hoặc mount file lên server.' : 'Use an absolute path approved by the administrator on the server host or container. The driver opens the path with the server process permissions. SQLite currently has no separate directory allowlist. The browser does not upload or mount files onto the server.'}</p></Prose>
                    <div className="grid sm:grid-cols-2 gap-3 text-sm">
                        <div className="p-5 border rounded-2xl bg-muted/20"><strong>Database Path</strong><p className="mt-2 text-muted-foreground">{t ? 'Đường dẫn phía server, không phải URL.' : 'Server-side path, not a URL.'}</p></div>
                        <div className="p-5 border rounded-2xl bg-muted/20"><strong>Host / Port / TLS</strong><p className="mt-2 text-muted-foreground">{t ? 'Không có kết nối mạng riêng cho file SQLite.' : 'No separate network connection for a SQLite file.'}</p></div>
                    </div>
                    <DocSubSection title={t ? 'File tồn tại và :memory:' : 'Existing files and :memory:'}>
                        <Prose><p>{t ? 'Nếu không có đường dẫn, strategy mặc định dùng :memory:. Database này thuộc handle đang mở và không phải kho dữ liệu bền vững; Test tạo rồi đóng pool nên dữ liệu in-memory của lần Test không được giữ cho phiên làm việc tiếp theo. Một đường dẫn gõ sai có thể mở/tạo file rỗng theo hành vi thư viện, vì vậy kiểm tra file ở server trước khi Test.' : 'Without a path, the strategy defaults to :memory:. That database belongs to the open handle and is not durable storage; Test creates and closes a pool, so its in-memory data is not retained for later work. A mistyped path may open/create an empty file according to the library’s behavior, so verify the server-side file before testing.'}</p></Prose>
                    </DocSubSection>
                </DocSection>
                <DocSection title={t ? 'Kiểm tra metadata chỉ đọc' : 'Read-only metadata checks'} icon={<Database className="w-5 h-5" />}>
                    <Prose><p>{t ? 'Các lệnh sau dùng cho một kết nối SQLite đã được cấp quyền và định tuyến phù hợp. Không cần tạo bảng hay sửa file để kiểm tra nội dung. Schema mặc định trong backend là main; public được quy về main khi quote bảng.' : 'Use these statements only with an authorized SQLite connection reached through a supported route. You do not need to create a table or modify the file to inspect its contents. The backend’s default schema is main; public maps to main when quoting tables.'}</p></Prose>
                    <CodeBlock title={t ? 'Kiểm tra kết nối SQLite' : 'Check the SQLite connection'}><CodeLine>SELECT sqlite_version() AS sqlite_version;</CodeLine></CodeBlock>
                    <CodeBlock title={t ? 'Liệt kê bảng và view có sẵn' : 'List existing tables and views'}><CodeLine>SELECT name, type</CodeLine><CodeLine>FROM main.sqlite_master</CodeLine><CodeLine>WHERE type IN ('table', 'view')</CodeLine><CodeLine>ORDER BY name</CodeLine><CodeLine>LIMIT 20;</CodeLine></CodeBlock>
                </DocSection>
                <DocSection title={t ? 'Giới hạn thực thi và sửa dòng' : 'Execution and row-edit limits'} icon={<ShieldAlert className="w-5 h-5" />}>
                    <ul className="list-disc pl-5 space-y-3 text-sm text-muted-foreground">
                        <li>{t ? 'Backend allowlist sửa/xóa dòng chứa SQLite, nhưng chỉ main (public được quy về main). Cần nhận diện dòng bằng khóa chính được metadata xác nhận và quyền ghi; không hỗ trợ sửa tùy ý ở schema đính kèm.' : 'The backend row-update/delete allowlist includes SQLite, but only main (public maps to main). It requires a metadata-verified primary-key identity and write permission; arbitrary editing of attached schemas is not supported.'}</li>
                        <li>{t ? 'Batch SQL dùng transaction của SQLite; không mở rộng thành transaction cho migration nhiều batch. Thư viện đồng bộ không cung cấp hủy query giữa chừng qua cancelActiveQuery.' : 'SQL batches use SQLite transactions; that does not create a transaction spanning multiple migration batches. The synchronous library does not expose mid-flight cancellation through cancelActiveQuery.'} <span className="sr-only" data-doc-fact="sqlite.cancellation">{capability.cancellation}</span></li>
                        <li>{t ? 'Giới hạn SQL chung vẫn áp dụng: ' : 'Shared SQL limits still apply: '}<span data-doc-fact="sql.rawResultRows">{DOCS_FACTS.sql.rawResultRows.toLocaleString(lang)}</span>{t ? ' dòng query thô và tối đa 100 statement mỗi yêu cầu. Giới hạn thời gian server không phải cơ chế interrupt cho better-sqlite3.' : ' raw-result rows and at most 100 statements per request. The server deadline is not an interrupt mechanism for better-sqlite3.'}</li>
                    </ul>
                    <Callout type="tip"><p>{t ? 'Để thử luồng giao diện end-to-end ngay, dùng PostgreSQL/MySQL đã có trong selector. Không đổi type SQLite sang postgres để vượt bộ lọc: driver và dữ liệu không tương thích.' : 'For a complete UI walkthrough today, use PostgreSQL/MySQL already exposed by the selector. Do not relabel SQLite as postgres to bypass filtering: the drivers and data are not compatible.'}</p></Callout>
                </DocSection>
                <DocSection title={t ? 'Vận hành và khắc phục lỗi' : 'Operations and troubleshooting'}>
                    <Prose><p>{t ? 'Xác nhận đúng volume/container, quyền filesystem, file backup nhất quán và khả năng đọc file trước khi cấp quyền kết nối. Không nhập đường dẫn của metastore Data Explorer hoặc file nhạy cảm trên server như một database khám phá. Database bị khóa cần được kiểm tra ở tiến trình đang giữ file; không mặc định retry thao tác ghi.' : 'Verify the correct volume/container, filesystem permissions, a consistent file backup, and readable file contents before granting connection access. Do not expose the Data Explorer metastore or sensitive server files as an exploration database. For a locked database, inspect the process holding the file; do not blindly retry writes.'}</p></Prose>
                    <p className="text-sm space-x-4"><a className="text-primary hover:underline" href={publicPath(lang, '/docs/database-capabilities')}>{t ? 'Ma trận hỗ trợ' : 'Capability matrix'}</a><a className="text-primary hover:underline" href={publicPath(lang, '/docs/data-handling')}>{t ? 'Xử lý dữ liệu' : 'Data handling'}</a><a className="text-primary hover:underline" href={publicPath(lang, '/docs/first-query')}>{t ? 'Truy vấn đầu tiên' : 'First query'}</a></p>
                </DocSection>
            </div>
        </DocPageLayout>
    );
}
