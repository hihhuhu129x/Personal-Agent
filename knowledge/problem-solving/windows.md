# CPU và chẩn đoán Windows

Phép đo CPU là mức sử dụng trong khoảng lấy mẫu. Mẫu cao là dấu hiệu cần đối chiếu qua nhiều lượt và với tiến trình lúc máy chậm. Một mẫu riêng chưa xác nhận nguyên nhân chậm. [Nguồn](../../README.md#kiểm-tra-tổng-hợp-pc)

## RAM và working set

Phép đo RAM theo ứng dụng cộng phần resident riêng theo tên tiến trình. Tổng working set có thể tính trùng trang bộ nhớ dùng chung. So RAM vật lý khả dụng lâu dài với số đo tiến trình trước khi suy luận thiếu RAM. [Nguồn](../../README.md#hỏi-trên-trang-chính)

## Dung lượng ổ và lưu trữ

Đọc dung lượng trống của ổ logic do người dùng chọn. Số đo folder-usage là tổng kích thước logic trong phạm vi đã quét, không dự báo số byte thực sự thu hồi. Đọc giới hạn của lượt quét rồi xác minh mục đích từng tệp. [Nguồn](../../README.md#dung-lượng-thư-mục-và-ứng-dụng-khởi-động)
