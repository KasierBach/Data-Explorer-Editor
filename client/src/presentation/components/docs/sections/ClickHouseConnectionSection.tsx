import { Database, Lock, ShieldAlert } from 'lucide-react';
import { DOCS_FACTS } from '@/core/docs/docsFacts';
import { publicPath } from '@/core/seo/publicRoutes';
import { Callout, CodeBlock, CodeLine, DocPageLayout, DocSection, Prose } from '../primitives';

export function ClickHouseConnectionSection({ lang }: { lang: 'vi' | 'en' }) {
    const t = lang === 'vi';
    const tls = DOCS_FACTS.tls;
    return (
        <DocPageLayout title={t ? 'Kết nối ClickHouse' : 'ClickHouse Connections'} subtitle={t ? 'Dùng HTTP interface của ClickHouse cho truy vấn phân tích, đồng thời hiểu rõ TLS, batch tuần tự và giới hạn sửa dòng.' : 'Use ClickHouse’s HTTP interface for analytical queries while understanding TLS, sequential batches, and row-edit limits.'}>
            <div data-doc-facts="sql tls" className="space-y-8">
                <div className="grid sm:grid-cols-3 gap-3 text-sm">
                    <div className="p-5 border rounded-2xl bg-muted/20"><strong>HTTP</strong><p className="font-mono mt-2" data-doc-fact="tls.clickhouseHttpPort">{tls.clickhouseHttpPort}</p></div>
                    <div className="p-5 border rounded-2xl bg-muted/20"><strong>HTTPS</strong><p className="font-mono mt-2" data-doc-fact="tls.clickhouseHttpsPort">{tls.clickhouseHttpsPort}</p></div>
                    <div className="p-5 border rounded-2xl bg-muted/20"><strong>{t ? 'Driver' : 'Driver'}</strong><p className="font-mono mt-2">@clickhouse/client</p></div>
                </div>
                <DocSection title={t ? 'Thiết lập form kết nối' : 'Configure the connection form'} icon={<Database className="w-5 h-5" />}>
                    <Prose><p>{t ? 'Mở Add Connection, chọn ClickHouse, đặt tên và điền Host không kèm giao thức, Port của HTTP interface, Username, Password và Database. Form chọn sẵn port 8123, username default và database cần được kiểm tra theo cấu hình server. Cổng native TCP 9000 không phải endpoint mà strategy này dùng.' : 'Open Add Connection, choose ClickHouse, and enter a name, a Host without a protocol, the HTTP-interface Port, Username, Password, and Database. The form presets port 8123 and username default; verify the database against your server configuration. Native TCP port 9000 is not the endpoint used by this strategy.'}</p></Prose>
                    <Prose><p>{t ? 'Bật Read Only cho khám phá dữ liệu và dùng tài khoản ClickHouse có quyền đọc thật. Test tạo/đóng client; health dispatcher hiện không gửi ping chuyên biệt cho ClickHouse, nên kết quả Test không chứng minh truy vấn tới server hay quyền đọc đã thành công. Sau khi lưu, chọn kết nối trong selector SQL rồi chạy kiểm tra SELECT nhỏ.' : 'Enable Read Only for exploration and use a ClickHouse account with actual read permissions. Test creates/closes a client; the health dispatcher currently does not issue a ClickHouse-specific ping, so a successful Test does not prove a server query or read permission succeeded. After saving, select it in the SQL selector and run a small SELECT check.'}</p></Prose>
                </DocSection>
                <DocSection title={t ? 'Giao thức và TLS thực tế' : 'Actual protocol and TLS behavior'} icon={<Lock className="w-5 h-5" />}>
                    <Prose><p>{t ? 'Backend mặc định dùng HTTPS cổng 8443 cho host từ xa, HTTP cổng 8123 cho loopback. Chỉ ALLOW_INSECURE_DATABASE_TLS=true cho phép rơi về HTTP từ xa nếu kết nối không yêu cầu TLS. Port được nhập cụ thể luôn có ưu tiên.' : 'The backend defaults to HTTPS on port 8443 for remote hosts and HTTP on port 8123 for loopback. Only ALLOW_INSECURE_DATABASE_TLS=true permits remote HTTP when the connection does not request TLS. An explicit port always takes precedence.'}</p></Prose>
                    <Callout type="warning"><p>{t ? 'Dùng clickhouses:// để yêu cầu HTTPS rõ ràng. clickhouse:// áp dụng mặc định theo host khi nhập URI. URI chỉ nhận một host và port tùy chọn, còn tham số query không hỗ trợ sẽ báo lỗi.' : 'Use clickhouses:// to require HTTPS explicitly. clickhouse:// uses the host-based default at import. The URI supports a single host and an optional port. Unsupported query options are rejected.'}</p></Callout>
                </DocSection>
                <DocSection title={t ? 'Kiểm tra và đọc metadata' : 'Verify and read metadata'}>
                    <CodeBlock title={t ? 'Kiểm tra endpoint chỉ đọc' : 'Read-only endpoint check'}><CodeLine>SELECT version() AS version, currentDatabase() AS database;</CodeLine></CodeBlock>
                    <CodeBlock title={t ? 'Các bảng trong database đang chọn' : 'Tables in the selected database'}><CodeLine>SELECT database, name, engine</CodeLine><CodeLine>FROM system.tables</CodeLine><CodeLine>WHERE database = currentDatabase()</CodeLine><CodeLine>ORDER BY name</CodeLine><CodeLine>LIMIT 20;</CodeLine></CodeBlock>
                    <Prose><p>{t ? 'Hãy đối chiếu database trả về với kết nối/tab đang dùng. Duyệt bảng và view phụ thuộc quyền hệ thống; không có dữ liệu metadata không đồng nghĩa database rỗng. Giới hạn query thô là ' : 'Compare the returned database with the connection/tab in use. Table and view discovery depends on system permissions; missing metadata does not necessarily mean an empty database. The raw-query limit is '}<span data-doc-fact="sql.rawResultRows">{DOCS_FACTS.sql.rawResultRows.toLocaleString(lang)}</span>{t ? ' dòng; dùng LIMIT nhỏ và tổng hợp phía server cho phân tích.' : ' rows; use small LIMITs and server-side aggregation for analysis.'}</p></Prose>
                </DocSection>
                <DocSection title={t ? 'Không giống transaction OLTP' : 'Not an OLTP transaction workflow'} icon={<ShieldAlert className="w-5 h-5" />}>
                    <ul className="list-disc pl-5 space-y-3 text-sm text-muted-foreground">
                        <li>{t ? 'Public row-update/delete và grid editing không cho ClickHouse qua allowlist nhận diện dòng. Strategy có phương thức ALTER TABLE UPDATE/DELETE bên trong, nhưng sự tồn tại của chúng không làm luồng sửa/xóa dòng public trở nên được hỗ trợ.' : 'Public row-update/delete and grid editing exclude ClickHouse from the verified-row-identity allowlist. Internal strategy methods for ALTER TABLE UPDATE/DELETE exist, but their existence does not make public row editing/deletion supported.'}</li>
                        <li>{t ? 'Batch chạy từng statement theo thứ tự, không có transaction rollback cả batch. Nếu statement sau lỗi, statement trước có thể đã commit; kết quả cuối cùng không phải chứng nhận mọi thay đổi có thể hoàn tác.' : 'Batches run statements sequentially without whole-batch transactional rollback. If a later statement fails, earlier statements may already have committed; the final result does not certify that every change can be undone.'}</li>
                        <li>{t ? 'cancelActiveQuery trả false cho ClickHouse. Đóng tab, Cancel hay timeout ở Data Explorer không bảo đảm query đã dừng trên server ClickHouse. Client có request_timeout 30 giây; đây là giới hạn riêng, không phải nâng được đơn giản bằng QUERY_TIMEOUT_MS.' : 'cancelActiveQuery returns false for ClickHouse. Closing a tab, selecting Cancel, or a Data Explorer timeout does not guarantee the query stopped on ClickHouse. The client has a 30-second request_timeout; this separate bound is not simply raised by QUERY_TIMEOUT_MS.'}</li>
                    </ul>
                    <Callout type="tip"><p>{t ? 'Nếu một thao tác ghi không rõ kết quả, kiểm tra query log và trạng thái bảng bằng công cụ quản trị ClickHouse trước khi chạy lại. Các ví dụ ở trang này chỉ đọc và không tạo fixture.' : 'If a write’s outcome is uncertain, inspect query logs and table state with ClickHouse administration tools before replaying it. This page’s examples are read-only and do not create fixtures.'}</p></Callout>
                </DocSection>
                <p className="text-sm space-x-4"><a className="text-primary hover:underline" href={publicPath(lang, '/docs/database-capabilities')}>{t ? 'Khả năng từng database' : 'Database capabilities'}</a><a className="text-primary hover:underline" href={publicPath(lang, '/docs/operational-limits')}>{t ? 'Giới hạn vận hành' : 'Operational limits'}</a><a className="text-primary hover:underline" href={publicPath(lang, '/docs/data-migration')}>{t ? 'Cẩn trọng khi migration' : 'Migration cautions'}</a></p>
            </div>
        </DocPageLayout>
    );
}
