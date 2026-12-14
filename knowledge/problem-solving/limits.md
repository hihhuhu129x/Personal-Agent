# Giới hạn snapshot và node_modules

Quan sát V2.3 trên checkout escape-string-regexp đã cài. Snapshot chạm giới hạn ở mục 16.001 khi mới cộng 61.775.517 byte. Toàn cây có 20.492 mục. Từ V2.4, cây node_modules cấp gốc có ngân sách riêng 48.000 mục và 384 MiB, vẫn được băm trước khi duyệt. [Nguồn](../../DEVLOG.md#v240--hội-thoại-tiếng-việt-và-snapshot-sau-cài)

## Giới hạn nhật ký npm và output-spam-limit

Quan sát V2.5.1 trên fixture. Agent giữ tối đa 8 KiB gồm 4 KiB đầu và 4 KiB cuối, nhưng lệnh vẫn chạy sau khi nhật ký bị lược. Quá 64 MiB đầu ra mới chạm trần chống spam. Phân biệt mã thoát thật với trạng thái lược, rồi đọc phần lỗi cuối nhật ký. [Nguồn](../../DEVLOG.md#v251--nhật-ký-chạy-dự-án)
