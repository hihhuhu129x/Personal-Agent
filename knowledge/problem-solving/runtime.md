# Node.js util.isDate và dependency cũ

Quan sát trên escape-string-regexp commit a7f7daba. core-assert trong bộ lint eslint-plugin-ava gọi util.isDate. Node 26 thiếu API này vì Node bỏ nó từ v23. Node 22.23.5 portable có util.isDate và lần chạy của người dùng đã qua lỗi cũ. [Nguồn](../../DEVLOG.md#v250--runtime-dự-án-và-báo-lỗi)

Dải engines.node >=12 vẫn khớp Node 26 trong ca đó. Dải khai báo không bao quát mọi dependency. Đối chiếu stack trace và cặp Node/npm thực tế. Nếu thử runtime khác, chạy lại chính kiểm thử đầy đủ theo phê duyệt riêng và chỉ kết luận theo mã thoát cuối.

## TypeScript và phiên bản dependency

Khi nhật ký có mã TS2322 hoặc TS2345, kiểm tra vị trí và hai kiểu dữ liệu trình biên dịch nêu. Các mã này có thể xuất phát từ mã nguồn hoặc khai báo kiểu của dependency. Với TS5023 hoặc TS6046, đối chiếu tùy chọn compilerOptions với phiên bản TypeScript mà bước build thực sự dùng. Cần thông tin phiên bản và trích đoạn lỗi để phân biệt các trường hợp.

## Optional dependencies theo nền tảng

Khi một gói như @rollup/rollup-* hoặc @esbuild/* vắng mặt, đối chiếu tên gói được yêu cầu, hệ điều hành, kiến trúc của runtime và tùy chọn omit của lần cài. Việc thiếu tên gói trong log riêng lẻ chưa xác nhận lý do cài đặt thất bại. Đọc log cài và manifest trước khi đề xuất thay đổi.

## Native binding, NODE_MODULE_VERSION và ERR_DLOPEN_FAILED

Giả thuyết cần kiểm chứng khi nạp module native thất bại. Binary có thể lệch ABI hoặc kiến trúc so với runtime thực tế. So NODE_MODULE_VERSION trong nhật ký, kiến trúc của runtime và yêu cầu của gói. ERR_DLOPEN_FAILED riêng lẻ chưa xác định ABI là nguyên nhân. [Nguồn](../../README.md#nodejs-portable-cho-một-dự-án)

## EBADENGINE và phân giải module

Với EBADENGINE, lấy tên gói và hai giá trị required, current trong log. Đối chiếu engines ở đúng phiên bản gói và xem dòng cảnh báo hay lỗi cùng mã thoát. engine-strict ảnh hưởng việc npm có từ chối cài khi runtime lệch yêu cầu hay không. [npm, engines](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#engines)

Với ENOENT, xác định thao tác và đường dẫn mà tiến trình dùng. Với MODULE_NOT_FOUND hoặc ERR_MODULE_NOT_FOUND, tìm import và tệp gọi. Đường dẫn tương đối được đối chiếu từ tệp gọi khi nạp module. Một tên gói cần đối chiếu với manifest, lockfile và log cài. [Node.js, lỗi hệ thống](https://nodejs.org/api/errors.html#common-system-errors) · [Phân giải CommonJS](https://nodejs.org/api/modules.html#all-together) · [Phân giải ES module](https://nodejs.org/api/esm.html#resolution-and-loading-algorithm)

## Git và Ollama

Git báo non-fast-forward khi thao tác đẩy không thể tiếp nối lịch sử của nhánh đích theo chính sách hiện hành. Trước khi chọn cách tích hợp, đối chiếu remote, tên nhánh và các commit chỉ có ở một phía. [Git, quy tắc fast-forward](https://git-scm.com/docs/git-push#_note_about_fast_forwards)

Với lỗi pull model manifest của Ollama, đối chiếu cả tên và tag model với thư viện. `ollama list` kiểm kê các model cục bộ. Dòng lỗi khi tải manifest chưa xác nhận model đã có trên máy. [Ollama CLI](https://docs.ollama.com/cli) · [Thư viện Ollama](https://ollama.com/search)
