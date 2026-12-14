# Bộ nhớ cục bộ

Nhật ký vận hành nằm ở các tệp JSONL cấp gốc, còn ghi chú do người dùng quản lý nằm trong `knowledge/records.json`. Git chỉ theo dõi tệp hướng dẫn này. Các lệnh quản lý, giới hạn và cách đọc kết quả có trong [README của dự án](../README.md).

Kho công việc `tasks/tasks.json` có schema, khóa ghi và vòng đời riêng. Snapshot, khóa và tệp staging đều là dữ liệu cục bộ đứng ngoài Git và phạm vi backup hiện hành.

Đặt tài liệu Markdown hoặc TXT đã rà soát ở `documents/` để trang Kiến thức lập chỉ mục dưới nhãn chưa xác minh. Thư mục tài liệu riêng đứng ngoài backup source. Chỉ đặt dữ liệu cần tra cứu và loại bỏ bí mật, thông tin định danh hoặc dữ liệu nhạy cảm trước khi sao chép.
