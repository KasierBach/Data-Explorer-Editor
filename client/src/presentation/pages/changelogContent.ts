import { normalizeAppLang, pickLocalizedText, type AppLang } from '@/core/utils/i18n';
import { CURRENT_RELEASE, getReleaseDate, LATEST_CHANGELOG_UPDATE, releaseAnchorId } from '@/core/productRelease';

export type ChangelogIconKey =
  | 'sparkles'
  | 'database'
  | 'code2'
  | 'shieldCheck'
  | 'zap'
  | 'globe'
  | 'testTube'
  | 'fileCode'
  | 'settings'
  | 'users';

export interface ChangelogFeature {
  icon: ChangelogIconKey;
  title: string;
  description: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  publishedOn?: string;
  title: string;
  badge?: string;
  features: ChangelogFeature[];
}

export interface ChangelogPageContent {
  seoTitle: string;
  seoDescription: string;
  heading: string;
  subtitle: string;
  releases: ChangelogRelease[];
}

function feature(
  lang: AppLang,
  icon: ChangelogIconKey,
  viTitle: string,
  enTitle: string,
  viDescription: string,
  enDescription: string,
): ChangelogFeature {
  return {
    icon,
    title: pickLocalizedText(lang, viTitle, enTitle),
    description: pickLocalizedText(lang, viDescription, enDescription),
  };
}

export function getChangelogReleaseId(release: ChangelogRelease): string {
  return releaseAnchorId(release.publishedOn ?? release.version);
}

export function getChangelogPageContent(
  lang: AppLang | string | null | undefined,
): ChangelogPageContent {
  const currentLang = normalizeAppLang(lang);

  return {
    seoTitle: 'Changelog | Data Explorer',
    seoDescription: pickLocalizedText(
      currentLang,
      'Những cập nhật mới nhất của nền tảng Data Explorer.',
      'The latest updates from the Data Explorer platform.',
    ),
    heading: pickLocalizedText(currentLang, 'Cập nhật sản phẩm', 'Changelog'),
    subtitle: pickLocalizedText(
      currentLang,
      'Theo dõi tính năng mới, cải tiến và bản sửa lỗi theo từng đợt phát hành.',
      'New features, improvements, and fixes from each Data Explorer release.',
    ),
    releases: [
      {
        ...LATEST_CHANGELOG_UPDATE,
        date: getReleaseDate(currentLang, LATEST_CHANGELOG_UPDATE.publishedOn),
        title: pickLocalizedText(
          currentLang,
          'Cải tiến kết nối, truy vấn và di chuyển dữ liệu',
          'Connection, query, and data migration improvements',
        ),
        badge: pickLocalizedText(currentLang, 'Mới nhất', 'Latest'),
        features: [
          feature(
            currentLang,
            'code2',
            'Định dạng SQL theo hệ quản trị cơ sở dữ liệu',
            'SQL formatting for the connected database',
            'Nút Format dùng cú pháp của hệ quản trị đang kết nối. Nếu định dạng thất bại, trình soạn thảo báo lỗi và giữ nguyên bản nháp.',
            'Format uses the SQL dialect of the selected connection. If formatting fails, the editor shows an error and preserves your draft.',
          ),
          feature(
            currentLang,
            'settings',
            'Điều khiển cây schema và vùng kết quả bằng bàn phím',
            'Keyboard controls for the schema tree and results pane',
            'Dùng phím mũi tên để điều hướng cây schema, phím Enter để mở bảng và bàn phím để chỉnh chiều cao giữa trình soạn thảo với vùng kết quả.',
            'Use the arrow keys to navigate the schema tree, Enter to open a table, and the keyboard to resize the editor and results panes.',
          ),
          feature(
            currentLang,
            'fileCode',
            'Xóa kết quả riêng từng tab và xuất CSV an toàn hơn',
            'Tab-specific Clear Results and safer CSV exports',
            'Clear Results chỉ xóa kết quả của tab đang mở. Khi xuất CSV, các ô văn bản trông giống công thức được xử lý dưới dạng văn bản, còn số âm vẫn giữ kiểu số.',
            'Clear Results affects only the active tab. CSV exports protect text that looks like a spreadsheet formula while preserving negative numbers as numbers.',
          ),
          feature(
            currentLang,
            'database',
            'Trạng thái rõ hơn khi di chuyển dữ liệu thất bại',
            'Clearer status for interrupted data migrations',
            'Khi di chuyển dữ liệu gặp lỗi, màn hình phân biệt số dòng đích đã xác nhận với số dòng có thể đã ghi. Nếu có dữ liệu đã ghi hoặc chưa rõ, bạn được nhắc kiểm tra đích trước khi thử lại.',
            'On failure, the app distinguishes rows the destination acknowledged from rows it may have written. If any writes are confirmed or uncertain, it prompts you to review the destination before retrying.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Xác thực kết nối và kiểm soát xuất dữ liệu',
            'Connection verification and export controls',
            'Kết nối bật TLS mặc định xác thực chứng chỉ. Thông tin đăng nhập SSH đã lưu được giữ ở máy chủ. Các nút xuất tích hợp tuân theo quyền của từng kết nối.',
            'TLS connections verify certificates by default. Saved SSH credentials stay on the server. Built-in exports follow each connection’s permissions.',
          ),
          feature(
            currentLang,
            'globe',
            'Redis và SQLite hiển thị rõ phạm vi hỗ trợ',
            'Clearer Redis and SQLite support',
            'Bạn có thể kiểm tra và lưu kết nối Redis hoặc SQLite. Giao diện ghi rõ khi workspace chưa hỗ trợ mở kết nối và giải thích cách SQLite dùng tệp trên máy chủ hoặc cơ sở dữ liệu trong bộ nhớ.',
            'You can test and save Redis and SQLite connections. The app explains when a connection cannot be opened in the workspace and how SQLite uses server-side files or an in-memory database.',
          ),
          feature(
            currentLang,
            'settings',
            'Phương thức thanh toán hiển thị theo cấu hình',
            'Checkout shows available payment methods',
            'Trang nâng cấp Pro chỉ hiện các phương thức thanh toán đã cấu hình trên máy chủ và báo rõ khi chưa có phương thức khả dụng.',
            'The Pro upgrade screen lists payment methods configured on the server and explains when none are available.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-27',
        date: getReleaseDate(currentLang, '2026-11-27'),
        title: pickLocalizedText(currentLang, 'Khôi phục phiên và truy vấn ổn định hơn', 'More reliable session and query recovery'),
        features: [
          feature(
            currentLang, 'shieldCheck',
            'Khôi phục phiên khi mở ứng dụng', 'Session recovery at startup',
            'Những yêu cầu làm mới phiên gửi đồng thời khi mở ứng dụng dùng chung một lượt làm mới, giảm lỗi đăng nhập lại ngoài ý muốn.',
            'Overlapping session refresh requests at startup share one refresh, reducing unexpected sign-in interruptions.',
          ),
          feature(
            currentLang, 'globe',
            'Tải lại giao diện trên Safari', 'Better recovery in Safari',
            'Giao diện có thể khôi phục khi Safari hoặc trình duyệt dùng WebKit không tải được một phần mã ứng dụng.',
            'The app can recover when Safari or another WebKit browser fails to load part of the application.',
          ),
          feature(
            currentLang, 'zap',
            'Giữ đúng trạng thái khi hủy truy vấn', 'Keep canceled queries canceled',
            'Kết quả trả về muộn không ghi đè trạng thái đã hủy. Ứng dụng cũng dọn kết nối Redis thuộc lượt chạy đó.',
            'Late results no longer replace the canceled state. The app also cleans up the Redis connection owned by that run.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-21',
        date: getReleaseDate(currentLang, '2026-11-21'),
        title: pickLocalizedText(currentLang, 'Trang pháp lý và chính sách dữ liệu', 'Legal pages and data handling'),
        features: [
          feature(
            currentLang, 'fileCode',
            'Chính sách riêng tư dễ tra cứu hơn', 'Easier-to-read Privacy Policy',
            'Chính sách làm rõ cách xử lý thông tin kết nối, nội dung workspace, tệp đính kèm và dữ liệu gửi đến AI tùy chọn.',
            'The policy explains how connection details, workspace content, attachments, and data sent to optional AI features are handled.',
          ),
          feature(
            currentLang, 'globe',
            'Điều khoản và trung tâm pháp lý song ngữ', 'Bilingual Terms and Legal Center',
            'Các trang tiếng Việt và tiếng Anh giúp tra cứu quyền truy cập, thanh toán, trách nhiệm khi chạy truy vấn và khác biệt giữa bản hosted với bản tự triển khai.',
            'Vietnamese and English pages explain access, billing, query responsibilities, and the differences between hosted and self-hosted use.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-14',
        date: getReleaseDate(currentLang, '2026-11-14'),
        title: pickLocalizedText(currentLang, 'Quyền kiểm soát AI theo tài khoản', 'Account-level AI controls'),
        features: [
          feature(
            currentLang, 'settings',
            'Bật hoặc tắt AI trong hồ sơ', 'Turn AI on or off in your profile',
            'Cài đặt AI áp dụng cho tài khoản và được dùng nhất quán trong trợ lý, gợi ý khi gõ và các thao tác AI trong workspace.',
            'The account-level AI setting applies across the assistant, inline suggestions, and AI actions in the workspace.',
          ),
          feature(
            currentLang, 'code2',
            'Xem lại nội dung do AI đề xuất', 'Review AI-generated changes',
            'Các thao tác sửa truy vấn bằng AI đưa đề xuất vào bản nháp để bạn kiểm tra trước khi chạy.',
            'AI query fixes put suggestions into the draft for review before you run them.',
          ),
          feature(
            currentLang, 'zap',
            'Thẻ Insights trên dashboard dễ đọc hơn', 'Easier-to-scan dashboard insights',
            'Thẻ Insights căn nội dung về bên trái để dễ đọc tiêu đề và số liệu.',
            'The Insights card aligns content to the left to make headings and figures easier to scan.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-08',
        date: getReleaseDate(currentLang, '2026-11-08'),
        title: pickLocalizedText(currentLang, 'Tài liệu song ngữ và tra cứu nội dung', 'Bilingual documentation and search'),
        features: [
          feature(
            currentLang, 'fileCode',
            'Thêm hướng dẫn cho từng công việc', 'More task-based guides',
            'Tài liệu bổ sung hướng dẫn chạy truy vấn đầu tiên, kết nối ClickHouse và SQLite, dùng NoSQL Studio và di chuyển dữ liệu.',
            'The docs add guides for running a first query, connecting to ClickHouse and SQLite, using NoSQL Studio, and migrating data.',
          ),
          feature(
            currentLang, 'globe',
            'Tìm tài liệu và chia sẻ liên kết', 'Find and share documentation',
            'Tìm kiếm gom kết quả theo chủ đề. Khi đổi ngôn ngữ, bạn có thể tiếp tục đọc đúng bài viết.',
            'Search groups results by topic. Switching languages keeps you on the same article.',
          ),
          feature(
            currentLang, 'settings',
            'Tra cứu ghi chú phát hành', 'Browse the release journal',
            'Changelog có mục lục, ô tìm theo tính năng và liên kết trực tiếp đến từng bản cập nhật.',
            'The changelog has an index, feature search, and a direct link to each update.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-06',
        date: getReleaseDate(currentLang, '2026-11-06'),
        title: pickLocalizedText(currentLang, 'Trang giới thiệu mới cho desktop và di động', 'A new landing page for desktop and mobile'),
        features: [
          feature(
            currentLang, 'globe',
            'Trang chủ tiếng Việt và tiếng Anh', 'Vietnamese and English landing pages',
            'Trang chủ mới giới thiệu quy trình kết nối, soạn truy vấn, xem kết quả và làm việc với schema bằng ảnh chụp giao diện.',
            'The new landing page uses product screenshots to show how to connect, write queries, inspect results, and browse schemas.',
          ),
          feature(
            currentLang, 'settings',
            'Điều hướng gọn hơn trên màn hình nhỏ', 'Simpler navigation on small screens',
            'Giao diện điều chỉnh theo chiều rộng màn hình. Nút đổi ngôn ngữ nhất quán hơn và liên kết Workspace mở đúng màn hình.',
            'The layout adapts to smaller screens. Language controls are more consistent, and Workspace links open the right screen.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-11-03',
        date: getReleaseDate(currentLang, '2026-11-03'),
        title: pickLocalizedText(currentLang, 'Độ ổn định của workspace và truy vấn', 'Workspace and query reliability'),
        features: [
          feature(
            currentLang, 'code2',
            'Giới hạn kết quả SQL và lưu bản nháp', 'SQL result limits and draft saving',
            'Giới hạn kết quả được áp dụng nhất quán hơn. Nội dung bản nháp đã lưu được ghi lại trước khi bắt đầu các yêu cầu chạy nền.',
            'Query result limits are enforced more consistently. Saved drafts are persisted before background requests begin.',
          ),
          feature(
            currentLang, 'database',
            'Duyệt dữ liệu MongoDB và Redis ổn định hơn', 'More reliable MongoDB and Redis browsing',
            'Kết quả MongoDB giữ kiểu BSON gốc. Giới hạn khi đọc và xuất Redis giúp workspace xử lý các tập dữ liệu lớn ổn định hơn.',
            'MongoDB results preserve native BSON types. Bounds on Redis reads and exports help the workspace handle large datasets.',
          ),
          feature(
            currentLang, 'settings',
            'Phiên đăng nhập và hộp thoại dễ sử dụng hơn', 'Improved session handling and dialogs',
            'Workspace xử lý tốt hơn khi phiên hết hạn. Chỉnh ảnh đại diện giữ tiêu điểm bàn phím trong hộp thoại hồ sơ.',
            'The workspace handles expired sessions more reliably. Avatar editing keeps keyboard focus within the profile dialog.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-09-09',
        date: getReleaseDate(currentLang, '2026-09-09'),
        title: pickLocalizedText(currentLang, 'Bình luận, phân quyền nhóm và AI dự phòng', 'Comments, team permissions, and AI fallback'),
        features: [
          feature(
            currentLang, 'users',
            'Bình luận có tệp đính kèm và lượt phản ứng', 'Comment attachments and reactions',
            'Bạn có thể sửa hoặc xóa bình luận của mình, đính kèm tệp, chèn emoji và nhắc đến đồng đội bằng tên.',
            'You can edit or delete your comments, attach files, add emoji, and mention teammates by name.',
          ),
          feature(
            currentLang, 'shieldCheck',
            'Phân quyền theo từng kết nối', 'Permissions per connection',
            'Nhóm có thể kiểm soát quyền truy cập chi tiết hơn cho từng kết nối được chia sẻ.',
            'Teams can manage access more precisely for each shared connection.',
          ),
          feature(
            currentLang, 'sparkles',
            'Nhà cung cấp AI dự phòng và theo dõi sử dụng', 'AI provider fallback and usage tracking',
            'Bạn có thể chọn nhà cung cấp AI dự phòng trong hồ sơ. Hệ thống theo dõi lượng token sử dụng.',
            'Choose a fallback AI provider in your profile. The system tracks token usage.',
          ),
        ],
      },
      {
        version: 'v1.6.7',
        publishedOn: '2026-09-06',
        date: getReleaseDate(currentLang, '2026-09-06'),
        title: pickLocalizedText(currentLang, 'Biểu đồ, sơ đồ ERD và phản hồi truy vấn', 'Charts, ER diagrams, and query feedback'),
        features: [
          feature(
            currentLang, 'database',
            'Biểu đồ tải đúng bảng và xử lý ô JSON', 'Charts load the right tables and handle JSON cells',
            'Danh sách bảng tải đúng khi chọn cơ sở dữ liệu. Biểu đồ hiển thị cảnh báo khi chỉ dùng tối đa 2.000 dòng từ một bảng lớn.',
            'The table list loads when you select a database. Charts warn when they use only up to 2,000 rows from a larger table.',
          ),
          feature(
            currentLang, 'settings',
            'Vừa khung cho sơ đồ ERD', 'Fit ER diagrams into view',
            'Nút vừa khung đưa toàn bộ sơ đồ vào vùng nhìn. ERD cũng xử lý việc bỏ bảng khỏi sơ đồ và tải lược đồ lớn ổn định hơn.',
            'The fit-view button brings the whole diagram into view. ERD also handles table removal and large schemas more reliably.',
          ),
          feature(
            currentLang, 'zap',
            'Phản hồi rõ hơn khi truy vấn gặp lỗi', 'Clearer query and validation feedback',
            'Yêu cầu truy vấn có thời hạn xử lý. Biểu mẫu hiển thị đầy đủ các lỗi xác thực để bạn sửa trong một lượt.',
            'Queries have an execution deadline. Forms show all validation errors so you can address them together.',
          ),
        ],
      },
      {
        version: CURRENT_RELEASE.tag,
        date: getReleaseDate(currentLang),
        title: pickLocalizedText(
          currentLang,
          'CockroachDB, MariaDB, kiểm thử bảo mật và nền tảng web',
          'CockroachDB, MariaDB, Security Testing & Web Platform Updates',
        ),
        features: [
          feature(
            currentLang,
            'database',
            'Nâng cấp strategy CockroachDB và MariaDB',
            'CockroachDB and MariaDB strategy improvements',
            'CockroachDB có riêng một strategy kế thừa Postgres với default port 26257 và metrics qua crdb_internal thay vì SQL chỉ có trên PostgreSQL; MariaDB có đủ views, functions, tham số hàm và chặn cập nhật rỗng trước khi sinh SQL sai cú pháp.',
            'CockroachDB now gets a dedicated Postgres-derived strategy with the 26257 default port and crdb_internal-based metrics instead of PostgreSQL-only SQL; MariaDB gains views, functions, function parameters, and a guard that blocks empty updates before invalid SQL is generated.',
          ),
          feature(
            currentLang,
            'settings',
            'TLS contract dùng chung cho MySQL/MariaDB và Redis',
            'Shared TLS contract for MySQL/MariaDB and Redis',
            'Form kết nối có toggle TLS riêng cho MySQL và MariaDB để tắt SSL cho server không hỗ trợ; kết nối Redis cũng được lưu flag TLS an toàn, kèm migration backfill giữ nguyên hành vi auto-TLS hiện tại.',
            'The connection form now has a TLS toggle for MySQL and MariaDB to disable SSL for servers that reject handshakes; Redis connections persist a proper TLS flag too, with a backfill migration preserving existing auto-TLS behavior.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Bộ pentest đối kháng cho guard SQL/NoSQL và HTTP layer',
            'Adversarial pentest suites for SQL/NoSQL guards and the HTTP layer',
            'Thêm các suite đối kháng cho identifier smuggling, IPv4-mapped IPv6, CSRF header spoofing và host rỗng; property-based fuzzing kiểm tra một số bất biến SQL và SSRF. Các suite này không chứng nhận mọi đầu vào hoặc mọi engine.',
            'Added adversarial suites for identifier smuggling, IPv4-mapped IPv6, spoofed CSRF headers, and empty hosts, plus property-based checks for selected SQL and SSRF invariants. These suites do not certify every input or engine.',
          ),
          feature(
            currentLang,
            'zap',
            'Nền web hardened: PWA, sitemap, security.txt và e2e billing',
            'Hardened web platform: PWA, sitemap, security.txt, and billing e2e',
            'Thêm PWA manifest, sitemap sinh từ danh sách route, security.txt cho responsible disclosure, html lang theo ngôn ngữ app và e2e cho trang return MoMo/ZaloPay. Ngày cập nhật sitemap, khi có, phản ánh nội dung đã rà soát chứ không phải clock của lần build.',
            'Added a PWA manifest, a route-generated sitemap, security.txt for responsible disclosure, locale-aware html lang, and MoMo/ZaloPay return-page E2E. Sitemap modification dates, where present, reflect reviewed content rather than the build clock.',
          ),
          feature(
            currentLang,
            'globe',
            'Tìm kiếm sidebar NoSQL theo index và hiển thị độ trễ query',
            'Indexed NoSQL sidebar search and query duration display',
            'Sidebar NoSQL điều hướng qua chỉ mục search mới, search service được tinh chỉnh lại, và kết quả query hiển thị thời lượng thực thi (durationMs) để đo hiệu năng trực tiếp.',
            'The NoSQL sidebar navigates through a new search index, the search service was refined, and query results now show execution duration (durationMs) for direct performance visibility.',
          ),
        ],
      },
      {
        version: 'v1.6.6',
        date: pickLocalizedText(currentLang, '29 tháng 8, 2026', 'August 29, 2026'),
        title: pickLocalizedText(
          currentLang,
          'Observability, điều khiển query & supply-chain CI',
          'Observability, Query Control & Supply-chain CI',
        ),
        features: [
          feature(
            currentLang,
            'zap',
            'Pino structured logging với correlation ID theo request',
            'Pino structured logging with per-request correlation IDs',
            'Production chạy pino structured logging kèm correlation ID cho từng request để truy vết lỗi xuyên suốt pipeline; môi trường dev vẫn giữ Nest default logger quen thuộc.',
            'Production runs pino structured logging with correlation IDs on every request for end-to-end tracing; development keeps the familiar Nest default logger.',
          ),
          feature(
            currentLang,
            'code2',
            'Hủy query đang chạy & panel Active Queries',
            'Running-query cancellation & the Active Queries panel',
            'Panel Active Queries liệt kê query đang chạy và cho yêu cầu hủy ở engine hỗ trợ: PostgreSQL dùng pg_cancel_backend, MySQL/MariaDB dùng KILL QUERY và SQL Server có request cancellation. MongoDB, SQLite, ClickHouse và Redis chưa có mid-flight cancellation trong app.',
            'The Active Queries panel lists running queries and requests cancellation on supported engines: PostgreSQL uses pg_cancel_backend, MySQL/MariaDB use KILL QUERY, and SQL Server supports request cancellation. The app does not provide mid-flight cancellation for MongoDB, SQLite, ClickHouse, or Redis.',
          ),
          feature(
            currentLang,
            'sparkles',
            'AI Explain cache theo SQL & follow-up prompts',
            'SQL-keyed AI Explain cache & follow-up prompts',
            'Editor giữ cache giải thích trong memory theo SQL, connection và database khi còn mount. Reload, regenerate hoặc prompt follow-up có thể gọi AI lại và phát sinh chi phí; cache này không phải chính sách lưu trữ miễn phí lâu dài.',
            'The mounted editor keeps an in-memory explanation cache keyed by SQL, connection, and database. Reloading, regeneration, or a custom follow-up can call AI again and incur cost; this is not a persistent zero-cost cache.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'CI supply-chain: Trivy, SBOM, pin image & vá CVE Docker',
            'Supply-chain CI: Trivy, SBOM, pinned images & Docker CVE patches',
            'Pipeline containers thêm Trivy vulnerability scanning, sinh SBOM, pin base image; image runtime được strip npm toolchain và nâng cấp OS package để vá CVE-2026-73566.',
            'The containers pipeline adds Trivy vulnerability scanning, SBOM generation, and pinned base images; the runtime image strips the npm toolchain and upgrades OS packages to patch CVE-2026-73566.',
          ),
          feature(
            currentLang,
            'testTube',
            'Nightly benchmark, Firefox E2E & sửa bypass SSRF IPv4-mapped IPv6',
            'Nightly benchmarks, Firefox E2E & the IPv4-mapped IPv6 SSRF fix',
            'Thêm benchmark chạy nightly, ma trận Playwright mở rộng sang Firefox, property-based fuzzing cho guard; đồng thời phát hiện và vá bypass SSRF qua địa chỉ IPv4-mapped IPv6.',
            'Added nightly benchmarks, an expanded Playwright matrix including Firefox, and property-based guard fuzzing; also discovered and fixed an SSRF bypass via IPv4-mapped IPv6 addresses.',
          ),
          feature(
            currentLang,
            'globe',
            'i18n cho thông báo bảo mật server & sửa chuẩn React',
            'Localized server security messages & React correctness fixes',
            'Thông báo lỗi bảo mật phía server được bản địa hóa hoặc chuẩn hóa, các chuỗi tiếng Việt cứng trong AI chat UI được đưa vào i18n, cùng các bản sửa QueryResult typing và React purity violations.',
            'Server-side security messages are localized or normalized, hardcoded Vietnamese strings in the AI chat UI moved into i18n, alongside QueryResult typing and React purity-violation fixes.',
          ),
        ],
      },
      {
        version: 'v1.6.5',
        date: pickLocalizedText(currentLang, '31 tháng 7, 2026', 'July 31, 2026'),
        title: pickLocalizedText(
          currentLang,
          'Provider AI hardened, billing race-safe & DataGrid an toàn production',
          'Hardened AI Providers, Race-safe Billing & Production-safe DataGrid',
        ),
        features: [
          feature(
            currentLang,
            'settings',
            'Custom AI provider lưu được, xác minh được và form thiết kế lại',
            'Custom AI providers persist, verify, and get a redesigned form',
            'Provider OpenAI-compatible do người dùng tự thêm giờ được lưu bền vững, xác minh bằng cách gọi thử endpoint trước khi dùng, và màn hình cấu hình được thiết kế lại với validation chặt hơn cho từng trường.',
            'User-added OpenAI-compatible providers now persist reliably, verify against the endpoint before use, and the configuration screen was redesigned with stricter per-field validation.',
          ),
          feature(
            currentLang,
            'sparkles',
            'PDF gửi native tới provider & migration sang Google GenAI SDK',
            'Native PDF delivery & Google GenAI SDK migration',
            'PDF tối đa 5 MB có thể gửi native tới provider hỗ trợ; text vẫn được trích xuất làm fallback với giới hạn độ dài. Lane Gemini chuyển sang Google GenAI SDK để đồng bộ integration.',
            'PDFs up to 5 MB can be delivered natively to a capable provider, while extracted text remains a length-limited fallback. Gemini integrations migrated to the Google GenAI SDK.',
          ),
          feature(
            currentLang,
            'globe',
            'Khả năng model hiển thị rõ & preflight trước khi chạy',
            'Surfaced model capabilities & preflight checks',
            'Catalog model cho biết năng lực thực (vision, PDF, live search) khớp với provider đang cấu hình, availability được preflight trước request, và lời giải thích AI có cơ chế sửa query an toàn thay vì chạy mù.',
            'The model catalog now reflects real capabilities (vision, PDF, live search) matching the configured provider, availability is preflighted before requests, and AI explanations offer a safe query-correction handoff instead of blind execution.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Auth hardened và thực thi multi-statement theo engine',
            'Hardened auth and engine-aware multi-statement execution',
            'Siết token refresh, OAuth identity linking và billing race conditions. SQL nhiều câu dùng transaction ở engine hỗ trợ; MySQL DDL có thể commit ngầm, ClickHouse chạy tuần tự không atomic. Không giả định mọi script sẽ rollback toàn bộ khi lỗi.',
            'Hardened token refresh, OAuth identity linking, and billing race handling. Multi-statement SQL uses transactions where supported; MySQL DDL may commit implicitly and ClickHouse runs sequentially without atomic rollback. Do not assume every script is fully rolled back on failure.',
          ),
          feature(
            currentLang,
            'zap',
            'DataGrid CSV production-safe & error boundary phục hồi',
            'Production-safe CSV DataGrid & recoverable error boundary',
            'Import/export CSV xử lý đúng encoding, delimiter và dữ liệu lớn; ứng dụng có error boundary cho phép phục hồi sau lỗi render thay vì màn hình trắng; dashboard giữ snapshot cũ khi refresh thất bại.',
            'CSV import/export now handles encoding, delimiters, and large payloads correctly; the app gained a recoverable error boundary instead of a white screen; dashboards preserve the previous snapshot when a refresh fails.',
          ),
        ],
      },
      {
        version: 'v1.6.4',
        date: pickLocalizedText(currentLang, '22 tháng 6, 2026', 'June 22, 2026'),
        title: pickLocalizedText(
          currentLang,
          'Cấu hình AI linh hoạt, query guard thông minh & phủ song ngữ rộng hơn',
          'Flexible AI Configuration, Smarter Query Guards & Broader Localization',
        ),
        features: [
          feature(
            currentLang,
            'settings',
            'Cấu hình AI theo vai trò & provider tùy chỉnh',
            'Role-based AI configuration & custom providers',
            'Thêm trung tâm cấu hình AI riêng để chọn model cho Assistant, Explain, SQL và NoSQL, đồng thời lưu provider OpenAI-compatible tùy chỉnh với model mặc định riêng cho từng nguồn.',
            'Added a dedicated AI configuration hub for Assistant, Explain, SQL, and NoSQL model selection, plus custom OpenAI-compatible providers with their own default models.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Cảnh báo truy vấn bớt ồn và đúng trọng tâm hơn',
            'Higher-signal query safety warnings',
            'Siết lại lớp phân tích truy vấn để chỉ nâng cảnh báo ở các thao tác thật sự rủi ro, giảm cảnh báo giả cho những lệnh tạo dữ liệu thông thường và làm rõ lý do trước khi chạy.',
            'Tightened query analysis so warnings focus on genuinely risky actions, cut down false alarms on routine creation flows, and explain the reason more clearly before execution.',
          ),
          feature(
            currentLang,
            'code2',
            'AI Explain và SQL Steps liền mạch hơn trong editor',
            'Smoother AI Explain and SQL Steps inside the editor',
            'Bổ sung luồng giải thích truy vấn bằng AI, dialog SQL Steps để sắp xếp và chạy tuần tự nhiều đoạn SQL, cùng các tinh chỉnh toolbar giúp workflow trong editor mạch lạc hơn.',
            'Added AI-powered query explanation, an SQL Steps dialog for reordering and running multi-step SQL sequences, and toolbar refinements that make the editor workflow feel more cohesive.',
          ),
          feature(
            currentLang,
            'zap',
            'Tối ưu hot-path thật và có benchmark đi kèm',
            'Hot-path performance backed by real benchmarks',
            'Tăng tốc table-window browsing, adaptive migration batching, search indexing và các đường đọc dữ liệu quan trọng, đồng thời công bố baseline hiệu năng để theo dõi các đợt tối ưu sau.',
            'Accelerated table-window browsing, adaptive migration batching, search indexing, and other critical data-access paths while publishing a real performance baseline for future tuning passes.',
          ),
          feature(
            currentLang,
            'globe',
            'Phủ song ngữ sâu hơn cho workspace, docs và landing',
            'Deeper bilingual coverage for workspace, docs, and landing',
            'Mở rộng shared content map và i18n cho nhiều màn hình hơn, giúp các khu vực workspace, tài liệu và landing giữ ngữ nghĩa nhất quán hơn giữa tiếng Việt và tiếng Anh.',
            'Expanded the shared content map and i18n coverage so more workspace, documentation, and landing surfaces stay semantically consistent in Vietnamese and English.',
          ),
        ],
      },
      {
        version: 'v1.6.3',
        date: pickLocalizedText(currentLang, '13 tháng 6, 2026', 'June 13, 2026'),
        title: pickLocalizedText(
          currentLang,
          'AI đầu ra thống nhất, NoSQL hành động được & runtime gọn hơn',
          'Unified AI Outputs, Actionable NoSQL & Leaner Runtime',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'Structured outputs dùng chung cho chat, SQL và NoSQL',
            'Shared structured outputs across chat, SQL, and NoSQL',
            'Hợp nhất cơ chế đầu ra có cấu trúc để AI trả lời ổn định hơn giữa chat tự do, sinh SQL và luồng hỗ trợ NoSQL, giảm nhánh xử lý riêng và giúp kết quả dễ tái sử dụng hơn.',
            'Unified structured outputs so freeform chat, SQL generation, and NoSQL assistance behave more consistently while reducing one-off parsing paths and making results easier to reuse.',
          ),
          feature(
            currentLang,
            'database',
            'NoSQL có summary, mutation và phân tích sâu hơn',
            'NoSQL summaries, mutations, and deeper analysis',
            'Mở rộng NoSQL workspace với summary trực tiếp trên kết quả, hỗ trợ mutation rõ ràng hơn và các màn hình schema/visualize được làm lại để đọc hành vi dữ liệu tốt hơn.',
            'Expanded the NoSQL workspace with inline summaries, clearer mutation support, and reworked schema and visualize surfaces that make data behavior easier to inspect.',
          ),
          feature(
            currentLang,
            'globe',
            'Routing provider gọn hơn và dễ mở rộng hơn',
            'Leaner provider routing with broader extensibility',
            'Đơn giản hóa provider runner, gom lại logic tương thích OpenAI-style và mở rộng lane model để việc thêm provider hoặc đổi model bớt phụ thuộc vào các nhánh đặc biệt.',
            'Simplified the provider runner, consolidated OpenAI-style compatibility logic, and widened model lanes so adding providers or swapping models depends less on special-case branches.',
          ),
          feature(
            currentLang,
            'code2',
            'Replay hội thoại và prompt context ổn định hơn',
            'More stable conversation replay and prompt context',
            'Củng cố luồng replay hội thoại, ghép context và prompt builder để Assistant giữ mạch tốt hơn giữa các lượt trao đổi dài hoặc khi chuyển qua lại giữa SQL và NoSQL.',
            'Strengthened conversation replay, context assembly, and prompt building so the Assistant keeps its flow more reliably during longer exchanges or when switching between SQL and NoSQL.',
          ),
          feature(
            currentLang,
            'testTube',
            'Tái cấu trúc lớn cho màn hình NoSQL và visualize',
            'Major refactors across NoSQL and visualize screens',
            'Dọn lại kiến trúc của các màn hình tổng hợp, schema analysis và visualize để giảm logic rải rác, tăng độ tách bạch và tạo nền cho các vòng cải tiến UX về sau.',
            'Reworked the aggregation, schema analysis, and visualize screens to reduce scattered logic, improve separation of concerns, and prepare the ground for later UX iterations.',
          ),
        ],
      },
      {
        version: 'v1.6.2',
        date: pickLocalizedText(currentLang, '28 tháng 5, 2026', 'May 28, 2026'),
        title: pickLocalizedText(
          currentLang,
          'AI Vision mở rộng & catalog model mới',
          'Expanded AI Vision & New Model Catalog',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'Ảnh đính kèm & vision-aware routing',
            'Image attachments & vision-aware routing',
            'AI chat giờ nhận ảnh đính kèm trực tiếp trong prompt và tự ưu tiên lane có hỗ trợ vision khi tác vụ cần phân tích ảnh chụp màn hình, sơ đồ hoặc hình minh họa.',
            'AI chat now accepts direct image attachments in prompts and automatically prioritizes vision-capable lanes for screenshots, diagrams, and image-based tasks.',
          ),
          feature(
            currentLang,
            'globe',
            'Beeknoee chính thức vào routing',
            'Beeknoee added to routing',
            'Bổ sung provider Beeknoee vào hệ thống routing, kèm cấu hình môi trường riêng để chọn model rõ ràng thay vì nhét vào fallback ngầm.',
            'Added Beeknoee as a first-class routing provider with dedicated environment configuration instead of hiding it behind implicit fallback paths.',
          ),
          feature(
            currentLang,
            'database',
            'Catalog model riêng & MiniMax M2.7',
            'Dedicated model catalog & MiniMax M2.7',
            'Tách danh sách model AI Assistant thành catalog riêng, đồng thời mở rộng picker với Qwen 3 235B, GLM 4.7 Flash và MiniMax M2.7.',
            'Split the AI Assistant model list into a dedicated catalog and expanded the picker with Qwen 3 235B, GLM 4.7 Flash, and MiniMax M2.7.',
          ),
          feature(
            currentLang,
            'code2',
            'AI chat composer bóng bẩy hơn',
            'Polished AI chat composer',
            'Làm mới ô nhập AI với styling tốt hơn, animation mượt hơn, icon model rõ hơn và trải nghiệm soạn prompt trực quan hơn.',
            'Refreshed the AI chat composer with better styling, smoother animation, clearer model icons, and a more expressive prompt composition experience.',
          ),
          feature(
            currentLang,
            'zap',
            'Timeout AI 60 giây cho payload nặng',
            '60-second AI timeouts for heavier payloads',
            'Tăng timeout provider lên 60 giây để ổn định hơn khi gửi prompt dài, schema lớn hoặc ảnh có kích thước đáng kể.',
            'Raised provider timeouts to 60 seconds so larger prompts, heavier schema context, and image payloads complete more reliably.',
          ),
        ],
      },
      {
        version: 'v1.6.1',
        date: pickLocalizedText(currentLang, '21 tháng 5, 2026', 'May 21, 2026'),
        title: pickLocalizedText(
          currentLang,
          'Billing thật, quyền truy cập chặt hơn & trợ lý AI giàu ngữ cảnh',
          'Real Billing, Tighter Access Control & Richer AI Context',
        ),
        features: [
          feature(
            currentLang,
            'database',
            'Billing checkout thật với MoMo/ZaloPay',
            'Real billing checkout with MoMo/ZaloPay',
            'Thay pricing mock bằng flow thanh toán thật, có bảng plan, lưu subscription, webhook xử lý trạng thái và màn hình return cho checkout.',
            'Replaced mock pricing with a real checkout flow including plan definitions, subscription persistence, payment webhooks, and billing return handling.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Permission lọc theo resource & hardening bảo mật',
            'Resource-level permissions & security hardening',
            'Siết quyền truy cập connections, queries và dashboards theo resource policy thực tế, đồng thời tăng cường SSRF protection cho SSH tunnel và các đường AI nhạy cảm.',
            'Tightened access to connections, queries, and dashboards using resource-level policies while further hardening SSH tunnel SSRF protection and sensitive AI paths.',
          ),
          feature(
            currentLang,
            'zap',
            'DataGrid nhanh hơn, sâu hơn',
            'Faster, deeper DataGrid workflows',
            'Thêm cell inspector, bulk replace, highlight tìm kiếm, cuộn mượt hơn, virtualization tốt hơn cho NoSQL grid và caching thông minh hơn cho metadata/query.',
            'Added a cell inspector, bulk replace, search highlighting, smoother scrolling, stronger NoSQL virtualization, and smarter metadata/query caching.',
          ),
          feature(
            currentLang,
            'sparkles',
            'AI hiểu schema tốt hơn & prompt context giàu hơn',
            'Smarter schema-aware AI context',
            'AI context giờ có thêm sample rows, luật chuyên biệt cho NoSQL, giới hạn chống overflow và autocomplete chính xác hơn nhờ hiểu kiểu dữ liệu tốt hơn.',
            'AI context now includes sample rows, NoSQL-specific rules, overflow guards, and more accurate autocomplete thanks to stronger type awareness.',
          ),
          feature(
            currentLang,
            'globe',
            'Đa ngôn ngữ vi/en xuyên suốt',
            'End-to-end vi/en localization',
            'Triển khai i18n cho client, server, email templates và auth flow để thông báo, lỗi và UI chính đều hiển thị nhất quán bằng tiếng Việt hoặc tiếng Anh.',
            'Rolled out i18n across the client, server, email templates, and auth flows so key UI, errors, and notifications can stay consistent in Vietnamese or English.',
          ),
        ],
      },
      {
        version: 'v1.6.0',
        date: pickLocalizedText(currentLang, 'Giữa tháng 5, 2026', 'Mid May 2026'),
        title: pickLocalizedText(
          currentLang,
          'Kiến trúc nền AI & reasoning xuyên thấu',
          'AI Foundational Architecture & Reasoning Transparency',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'Xuyên thấu suy nghĩ AI',
            'AI Reasoning Transparency',
            'Bổ sung block Thought có thể gập mở ngay trong khung chat để hiển thị phần tóm tắt và phân tích logic của AI, tăng độ trong suốt và đáng tin cậy.',
            "Added a collapsible Thought block in the chat interface to show the AI's summary and reasoning process, improving transparency and trust.",
          ),
          feature(
            currentLang,
            'globe',
            'Routing động & fallback mượt hơn',
            'Dynamic AI Routing & Fallback',
            'Tái cấu trúc backend với các module routing và provider runner để hỗ trợ mạng lưới model đa dạng như OpenRouter, Groq cùng cơ chế fallback mượt hơn khi model chính quá tải.',
            'Refactored the backend with routing and provider runner modules to support diverse model networks like OpenRouter and Groq, plus smoother fallback behavior when the primary model is overloaded.',
          ),
          feature(
            currentLang,
            'database',
            'Mở rộng trợ lý AI cho NoSQL',
            'NoSQL AI Assistant Integration',
            'Phát triển NoSqlAiQueryBox mới, mang khả năng hoàn thiện mã, sửa lỗi cú pháp và khởi tạo query NoSQL trực tiếp trong không gian MongoDB.',
            'Introduced the new NoSqlAiQueryBox, bringing completion, syntax repair, and query generation directly into the MongoDB workspace.',
          ),
          feature(
            currentLang,
            'code2',
            'Nâng cấp quản lý state & UI chat',
            'Chat State & UI Overhaul',
            'Làm mới luồng quản lý hội thoại với aiChatSlice, useAiChat và AiChatInput mới để hỗ trợ lịch sử ngữ cảnh dài hơn và nhập liệu đa dòng mượt hơn.',
            'Overhauled the conversation state flow using aiChatSlice, useAiChat, and a new AiChatInput component to support longer-lived context and smoother multi-line input.',
          ),
          feature(
            currentLang,
            'zap',
            'Siết chặt autocomplete',
            'Autocomplete Hardening',
            'Siết context qua prompt builder, xử lý triệt để lỗi treo UI với timeout chặt hơn và ưu tiên các model cực nhanh như Gemini Flash Preview.',
            'Tightened prompt context, removed UI hang scenarios with stricter timeouts, and aggressively prioritized ultra-fast models like Gemini Flash Preview.',
          ),
        ],
      },
      {
        version: 'v1.5.0',
        date: pickLocalizedText(currentLang, '8 tháng 5, 2026', 'May 8, 2026'),
        title: pickLocalizedText(
          currentLang,
          'NoSQL Explorer parity & tinh chỉnh UX',
          'NoSQL Explorer Parity & UX Refinement',
        ),
        features: [
          feature(
            currentLang,
            'zap',
            'NoSQL workspace parity',
            'NoSQL Workspace Parity',
            'Đưa các phím tắt, menu File/Edit và công cụ Visualize/Diagram lên NoSQL để đồng nhất trải nghiệm với SQL.',
            'Brought shortcuts, File/Edit menus, and Visualize/Diagram tools to NoSQL for a more consistent workspace experience with SQL.',
          ),
          feature(
            currentLang,
            'fileCode',
            'Version history & metadata freshness',
            'Version History & Metadata Freshness',
            'Theo dõi lịch sử phiên bản của các thực thể và tự động cập nhật độ tươi của metadata để đảm bảo dữ liệu luôn chính xác.',
            'Added entity version history and automatic metadata freshness tracking so data stays accurate.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Org backup & migration preview',
            'Org Backup & Migration Preview',
            'Thêm hệ thống sao lưu tổ chức và công cụ xem trước migration để việc chuyển đổi hạ tầng an toàn hơn.',
            'Introduced organization backups and migration preview tooling to make infrastructure transitions safer.',
          ),
          feature(
            currentLang,
            'users',
            'Theo dõi hiện diện thời gian thực',
            'Real-time Presence Tracking',
            'Hiển thị ai đang cùng hoạt động trong workspace nhờ hệ thống presence theo thời gian thực.',
            'Shows who is active in the workspace in real time through presence tracking.',
          ),
          feature(
            currentLang,
            'sparkles',
            'Persistent workspace state',
            'Persistent Workspace State',
            'Ghi nhớ chiều cao bảng kết quả, chế độ xem Tree/Grid và các aggregation stages ngay cả sau khi tải lại trang.',
            'Persists result panel height, Tree/Grid view mode, and aggregation stages across page refreshes.',
          ),
          feature(
            currentLang,
            'globe',
            'Universal Visualize Hub',
            'Universal Visualize Hub',
            'Trang trực quan hóa giờ hỗ trợ đầy đủ NoSQL, cho phép tạo biểu đồ từ dữ liệu MongoDB mượt mà hơn.',
            'The visualization page now fully supports NoSQL, enabling smoother chart creation from MongoDB data.',
          ),
        ],
      },
      {
        version: 'v1.4.0',
        date: pickLocalizedText(currentLang, 'Đầu tháng 5, 2026', 'Early May 2026'),
        title: pickLocalizedText(
          currentLang,
          'Siết bảo mật & hardening hạ tầng',
          'Advanced Security & Infrastructure Hardening',
        ),
        features: [
          feature(
            currentLang,
            'shieldCheck',
            'Enterprise-grade security hardening',
            'Enterprise-Grade Security Hardening',
            'Siết SQL Guard chống lách EXEC, chặn lỗ hổng SSRF qua SSH tunnel và tăng quyền riêng tư cho team.',
            'Strengthened SQL Guard against EXEC bypasses, blocked SSH tunnel SSRF vectors, and tightened team privacy logic.',
          ),
          feature(
            currentLang,
            'sparkles',
            'Advanced data privacy',
            'Advanced Data Privacy',
            'Sanitize lỗi database chi tiết để tránh rò rỉ hạ tầng và bảo mật lại thông tin xác thực admin mặc định.',
            'Sanitized detailed database errors to prevent infrastructure leakage and further secured default admin credentials.',
          ),
          feature(
            currentLang,
            'settings',
            'Migration guardrails',
            'Migration Guardrails',
            'Áp dụng timeout an toàn cho các tiến trình migration lớn để tránh treo tài nguyên hệ thống.',
            'Applied safety timeouts to large migration flows to prevent resource exhaustion.',
          ),
          feature(
            currentLang,
            'zap',
            'Pentest & security validation',
            'Pentest & Security Validation',
            'Hoàn thành đợt kiểm tra an ninh nâng cao với các kịch bản tấn công logic thực tế.',
            'Completed an advanced security audit with real-world logic attack scenarios.',
          ),
        ],
      },
      {
        version: 'v1.3.1',
        date: pickLocalizedText(currentLang, 'Cuối tháng 4, 2026', 'Late April 2026'),
        title: pickLocalizedText(
          currentLang,
          'Cộng tác nhóm & polish trên mobile',
          'Team Collaboration & Mobile Polish',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'Organizations & shared workspaces',
            'Organizations & Shared Workspaces',
            'Thêm nền tảng cộng tác nhóm với organizations, members, roles và chia sẻ connections, queries, dashboards.',
            'Added the collaboration foundation for organizations, members, roles, and shared connections, queries, and dashboards.',
          ),
          feature(
            currentLang,
            'globe',
            'Mobile collaboration access',
            'Mobile Collaboration Access',
            'Teams giờ có thể mở từ menu avatar trên mobile, đồng thời các màn workspace, dialog và admin được tinh chỉnh tốt hơn cho màn nhỏ.',
            'Teams are now reachable from the avatar menu on mobile, while workspace, dialog, and admin screens are tuned for smaller layouts.',
          ),
          feature(
            currentLang,
            'testTube',
            'Connection diagnostics',
            'Connection Diagnostics',
            'ConnectionDialog có thêm Test Connection, đi kèm sửa lỗi UI và tinh chỉnh trải nghiệm thiết lập kết nối.',
            'ConnectionDialog now includes Test Connection alongside UI fixes and a smoother connection setup flow.',
          ),
          feature(
            currentLang,
            'database',
            'Realtime stability',
            'Realtime Stability',
            'SSE notifications, cache và luồng cập nhật nền được đồng bộ lại với backend API và hạ tầng Redis hiện tại.',
            'SSE notifications, cache, and background update flows were realigned with the current backend API and Redis infrastructure.',
          ),
        ],
      },
      {
        version: 'v1.3.0',
        date: pickLocalizedText(currentLang, 'Giữa tháng 4, 2026', 'Mid April 2026'),
        title: pickLocalizedText(
          currentLang,
          'AI thế hệ mới & type safety toàn diện',
          'Next-Gen AI & Comprehensive Type Safety',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'AI service decomposition',
            'AI Service Decomposition',
            'Tách AI service thành các sub-service chuyên biệt: routing, provider runner, chat completion và autocomplete.',
            'Decomposed the AI service into specialized sub-services for routing, provider runners, chat completion, and autocomplete.',
          ),
          feature(
            currentLang,
            'code2',
            'Type safety hoàn toàn',
            'Complete Type Safety',
            'Loại bỏ any, siết generic, tách AI constants và nâng chất lượng code theo SOLID, KISS, YAGNI, DRY.',
            'Removed any types, constrained generics, extracted AI constants, and improved code quality using SOLID, KISS, YAGNI, and DRY.',
          ),
          feature(
            currentLang,
            'database',
            'Redis caching & global search',
            'Redis Caching & Global Search',
            'Bổ sung query result caching, global schema search, real-time SSE notifications và session management tốt hơn.',
            'Added query result caching, global schema search, real-time SSE notifications, and more efficient session management.',
          ),
          feature(
            currentLang,
            'zap',
            'AI-powered SQL generation',
            'AI-Powered SQL Generation',
            'Tạo SQL tự động từ ngôn ngữ tự nhiên và semantic search cho database objects.',
            'Added SQL generation from natural language plus semantic search for database objects.',
          ),
        ],
      },
      {
        version: 'v1.2.0',
        date: pickLocalizedText(currentLang, 'Đầu tháng 4, 2026', 'Early April 2026'),
        title: pickLocalizedText(
          currentLang,
          'ERD thông minh & thông báo thời gian thực',
          'Smart ERD & Real-time Notifications',
        ),
        features: [
          feature(
            currentLang,
            'code2',
            'ERD performance optimization',
            'ERD Performance Optimization',
            'Tối ưu performance và độ rõ ràng khi trực quan hóa ERD với Redis caching và smart suggestions.',
            'Improved ERD performance and visual clarity with Redis caching and smart suggestions.',
          ),
          feature(
            currentLang,
            'globe',
            'Real-time SSE notifications',
            'Real-time SSE Notifications',
            'Thông báo thời gian thực qua Server-Sent Events cho query status và system updates.',
            'Added real-time notifications via Server-Sent Events for query status and system updates.',
          ),
          feature(
            currentLang,
            'testTube',
            'Client-side testing suite',
            'Client-side Testing Suite',
            'Thêm unit tests cho ConnectionService và SavedQueryService để tăng độ tin cậy.',
            'Added unit tests for ConnectionService and SavedQueryService to improve reliability.',
          ),
        ],
      },
      {
        version: 'v1.1.0',
        date: pickLocalizedText(currentLang, 'Cuối tháng 3, 2026', 'Late March 2026'),
        title: pickLocalizedText(
          currentLang,
          'Nâng cấp UI & tinh chỉnh hooks',
          'UI Upgrade & Hooks Refinement',
        ),
        features: [
          feature(
            currentLang,
            'sparkles',
            'Landing page dark mode cinematic',
            'Cinematic Dark Mode Landing Page',
            'Nâng cấp giao diện landing page với dark mode cinematic, animation mượt và visual effect tốt hơn.',
            'Upgraded the landing page with a cinematic dark theme, smoother animation, and richer visual effects.',
          ),
          feature(
            currentLang,
            'code2',
            'Query/ERD hooks alignment',
            'Query ERD Hooks Alignment',
            'Căn chỉnh Query và ERD hooks, sửa TypeScript errors và dọn code không dùng.',
            'Aligned Query and ERD hooks, fixed TypeScript errors, and cleaned up unused code.',
          ),
        ],
      },
      {
        version: 'v1.0.5',
        date: pickLocalizedText(currentLang, 'Giữa tháng 3, 2026', 'Mid March 2026'),
        title: pickLocalizedText(
          currentLang,
          'Chất lượng code & sửa type',
          'Code Quality & Type Fixes',
        ),
        features: [
          feature(
            currentLang,
            'settings',
            'Refactor theo SOLID, KISS, YAGNI, DRY',
            'SOLID, KISS, YAGNI, DRY Refactoring',
            'Cải thiện chất lượng code với các nguyên tắc thiết kế phần mềm rõ trách nhiệm và dễ bảo trì hơn.',
            'Improved code quality with software design principles focused on clarity, boundaries, and maintainability.',
          ),
          feature(
            currentLang,
            'fileCode',
            'Gỡ lỗi TypeScript',
            'TypeScript Error Resolution',
            'Sửa lỗi TypeScript, dọn props không dùng và siết lại kiểu dữ liệu.',
            'Fixed TypeScript errors, cleaned up unused props, and tightened types.',
          ),
        ],
      },
      {
        version: 'v1.0.0',
        date: pickLocalizedText(currentLang, 'Cuối tháng 1, 2026', 'Late January 2026'),
        title: pickLocalizedText(currentLang, 'Nền tảng cốt lõi', 'The Core Platform Genesis'),
        features: [
          feature(
            currentLang,
            'database',
            'Kiến trúc NestJS & Prisma',
            'NestJS & Prisma Backbone',
            'Backend ổn định hỗ trợ OAuth, JWT và mã hóa AES-256-GCM.',
            'Shipped a stable backend supporting OAuth, JWT, and AES-256-GCM encryption.',
          ),
          feature(
            currentLang,
            'shieldCheck',
            'Auth service spec',
            'Auth Service Specification',
            'Bổ sung auth service specification và cấu hình thư mục agent.',
            'Added the auth service specification and agent directory configuration.',
          ),
        ],
      },
    ],
  };
}
