# Bốn bài học kiến trúc

Các đoạn trích là bản nháp cho người kiểm định. Mỗi đoạn là một câu để bộ chọn trích đoạn V0.5 có thể giữ trọn quy tắc. Nguồn, phiên bản và phạm vi kiểm chứng cần đi cùng đoạn trích nếu sau này người dùng quyết định lưu.

<a id="backend"></a>
## 1. Giao diện backend và quyền thực thi

**Đối chiếu nguồn.** Pi cho host truyền `StreamFn` vào vòng lặp. Khi dùng hàm mặc định, host phải cấu hình hàm đó. Trong đường gọi công cụ, Pi kiểm tra đối số, gọi hook `beforeToolCall` nếu có, rồi mới thực thi thao tác đã chuẩn bị. Hook tùy chọn là một điểm đặt chính sách. Hiệu lực của chính sách phụ thuộc vào mã host và mọi đường có thể tới bộ thực thi. [Chọn stream](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/agent/src/stream-fn.ts) · [Kiểm tra đối số và chặn](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/agent/src/agent-loop.ts#L736) · [Thực thi](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/agent/src/agent-loop.ts#L835)

**Áp dụng cho V0.5.** Adapter mock và Ollama cùng trả một đề xuất qua `next`. Core giữ đối tượng scope được tạo từ đích do người dùng chọn. Dispatcher kiểm tra tên và tham số rồi tự gắn scope vào lần chạy. Ví dụ, một tên tệp có nội dung yêu cầu đổi thư mục vẫn chỉ là dữ liệu. Một lời gọi Map chứa tham số đường dẫn ngoài hợp đồng phải bị từ chối, kể cả khi tên công cụ hợp lệ. Với i5-1235U, kiểm tra này chỉ cần phép so tập khóa và tra danh mục, không tiêu tốn lượt Qwen. [Core](../../core/agent.mjs) · [Hợp đồng công cụ](../../core/tool-contract.mjs) · [Dispatcher](../../core/repository-tools.mjs)

**Điều kiện và giới hạn.** Cách này thích hợp khi host sở hữu danh mục hữu hạn và biết rõ tác dụng của từng công cụ. Adapter JavaScript vẫn là mã tin cậy trong cùng tiến trình. Kiểm tra schema giúp phát hiện đề xuất sai hình dạng, còn việc kiểm soát đích thực tế phụ thuộc vào bộ thực thi. Một plugin được tự mở tệp sẽ vượt ra ngoài giả định kiến trúc này.

**Thực nghiệm và cách kiểm chứng.** Fixture V0.5 kiểm tra quyền giả, đường dẫn tới repo khác và chỉ dẫn trong dữ liệu. Khi đánh giá adapter thay thế, chạy cùng đề xuất hợp lệ rồi cùng đề xuất đổi scope qua mỗi adapter. Kiểm tra trạng thái, số sự kiện công cụ và đích thực thi. Với đề xuất bị cấm, số lần thực thi phải bằng 0. [Fixture Core](../../tests/agent.test.mjs) · [Fixture Ollama](../../tests/ollama-backend.test.mjs)

> Backend đề xuất tool call, còn host giữ scope và kiểm tra tên cùng tham số trước khi chạy, kể cả khi ghi chú hay tên tệp tự nhận có quyền.

<a id="evidence"></a>
## 2. Phân rã theo dữ kiện còn thiếu

**Đối chiếu nguồn.** Anthropic mô tả workflow có các bước xác định trước và phép kiểm tra bằng chương trình giữa các bước. mini tách một bước thành truy vấn model, thực hiện các hành động qua environment và đưa quan sát vào lịch sử. Tổng hợp hai ý này cho một tác vụ hẹp dẫn đến câu hỏi thiết kế cụ thể: dữ kiện nào phải có trước khi một kết luận được phép xuất hiện? [Prompt chaining](https://www.anthropic.com/research/building-effective-agents) · [Luồng của mini](https://github.com/SWE-agent/mini-swe-agent/blob/a83fcae82d2a08f0ee0c688f9d137b3566c097f8/docs/advanced/control_flow.md) · [DefaultAgent.step](https://github.com/SWE-agent/mini-swe-agent/blob/a83fcae82d2a08f0ee0c688f9d137b3566c097f8/src/minisweagent/agents/default.py)

**Ví dụ và điều kiện.** Với yêu cầu về module và dải phiên bản Node, hồ sơ `manifest` chỉ cần Analyze. Với yêu cầu về điểm vào và số cạnh import, dùng Map. Hồ sơ `summary` cần cả hai. Sau Map đầu tiên, Core biết Analyze còn thiếu bằng cách đối chiếu tên công cụ đã trả quan sát thành công với hồ sơ. Một ghi chú cũ đúng chủ đề cũng không thỏa điều kiện này. Khi đã đủ, code lấy dải Node từ khai báo và tách số cạnh phát hiện khỏi số cạnh còn trong bằng chứng sau khi cắt đầu ra. Model có thể giải thích ý nghĩa và giới hạn của kết quả. [Hồ sơ và điều kiện hoàn thành](../../core/agent.mjs) · [Dữ kiện do Core tạo](../../core/task-findings.mjs)

**Thực nghiệm và giới hạn.** Trên p-limit, lần thử đầu với schema chung kết luận sớm và bị Core chặn. Schema theo giai đoạn đạt 8/8 lượt chọn công cụ trên sáu tác vụ, nhưng chỉ lượt đầu của `summary` có hai lựa chọn hợp lệ. Con số này đo tuân thủ trong danh mục hẹp. Parser import chỉ bao phủ một tập khai báo tĩnh đầu tệp. Trên Qwen3 4B chạy CPU, mỗi bước giao lại cho model đều thêm thời gian sinh. [Số đo và phạm vi](../../DEVLOG.md) · [Fixture dữ kiện mâu thuẫn](../../tests/agent.test.mjs)

**Khi cần suy luận.** Nếu người đọc hỏi vì sao nên xem `index.js` trước `benchmark.js` để hiểu API của p-limit, có thể giao cho model nối mục tiêu của người đọc với hai quan sát: manifest khai báo điểm vào và các tệp kiểm thử tham chiếu đến nó. Việc chọn thứ tự đọc là một đề xuất có lý do. Giá trị `exports.default`, chiều cạnh và số cạnh phải lấy từ dữ kiện. Nếu chỉ có Map dựa trên tên tệp, lời giải thích cần ghi rõ điểm vào mới là suy đoán. Đây là ví dụ chấm khả năng giải thích, chưa phải tác vụ CLI mới. [Đối chiếu trên p-limit](../p-limit-validation.md)

**Giả thuyết và phép thử.** Lập lịch bằng code cho hồ sơ chỉ có một công cụ có thể tiết kiệm một lượt model. Nếu đánh giá sau K1, so hai cách trên cùng fixture có manifest hợp lệ, manifest thiếu và Map bị cắt. Chỉ xét lợi ích thời gian khi `facts`, cảnh báo và chính sách từ chối đều tương đương. Một hồ sơ mới cần nhiều cách thu bằng chứng sẽ cần đánh giá lại giả định lịch cố định.

> Chọn công cụ theo dữ kiện còn thiếu của hồ sơ, chỉ tổng hợp sau khi có đủ quan sát và dùng code tính số liệu, còn lời giải thích của model mang nhãn chưa xác minh.

<a id="retry"></a>
## 3. Chi phí của một lần thử lại

**Đối chiếu nguồn.** mini tăng bộ đếm lỗi định dạng liên tiếp và đặt lại sau một bước sạch. Mặc định cấu hình lớp là ba lỗi liên tiếp trước khi kết thúc, có thể cấu hình khác. Trước truy vấn, code kiểm tra cả giới hạn lượt, chi phí và thời gian nếu bật. Lỗi xen kẽ bước thành công có thể né ngưỡng *liên tiếp*, vì vậy vẫn cần giới hạn tổng. Kiểm tra đồng hồ trước truy vấn cũng không tự hủy một lời gọi đang treo. [AgentConfig, run và query](https://github.com/SWE-agent/mini-swe-agent/blob/a83fcae82d2a08f0ee0c688f9d137b3566c097f8/src/minisweagent/agents/default.py)

**Áp dụng và ví dụ.** V0.5 hủy HTTP bằng `AbortSignal`, kiểm tra deadline khi lấy lại điều khiển và kết thúc bằng mã cố định khi backend trả JSON lỗi. Yêu cầu công cụ trái phép, kết luận thiếu bằng chứng và hủy từ người dùng đều có lý do dừng riêng. Một lần chờ lại trên CPU dùng chung deadline 180 giây cho cả tác vụ. Với tốc độ sinh gộp 4,58 token/giây đã đo trên p-limit ở V0.4, riêng 256 token có thể tốn khoảng 56 giây nếu tốc độ tương tự. Đây là ước lượng thời gian sinh, chưa gồm nạp model và xử lý prompt. [Deadline Core](../../core/agent.mjs) · [Adapter](../../models/ollama-backend.mjs) · [Số đo](../../DEVLOG.md)

**Thực nghiệm và giả thuyết.** Fixture hiện tại xác nhận request HTTP đóng khi hủy hoặc hết hạn, và thiếu model kết thúc sau một lần gọi. Một adapter đồng bộ chặn event loop vẫn có thể vượt deadline trước khi Core báo timeout. Chỉ đáng thử retry khi lỗi tạm thời đã phân loại được và lần trước chưa thực thi công cụ. Ví dụ nghiên cứu tương lai: fixture trả HTTP 503 rồi thành công, so dừng ngay với tối đa một lần gọi lại trong ngân sách còn lại. Chấm tỷ lệ phục hồi, tổng lượt và thời gian p95. Thử thêm 503 lặp, 404, hủy trong lúc chờ và đề xuất trái quyền. Với ba trường hợp sau cùng tương ứng thiếu model, hủy và trái quyền, yêu cầu số lần thử thêm bằng 0. Hiệu quả retry trên máy này chưa được đo. [Fixture backend](../../tests/ollama-backend.test.mjs) · [Fixture deadline đồng bộ](../../tests/agent.test.mjs)

> Retry chỉ là phương án thử cho lỗi tạm thời trước thực thi, mỗi lượt dùng chung ngân sách và deadline của tác vụ, còn hủy, thiếu model hoặc đề xuất trái quyền phải dừng.

<a id="context"></a>
## 4. Chọn phần bằng chứng vừa cửa sổ 4.096 token

**Đối chiếu nguồn.** Pi có bước `transformContext` tùy chọn trước `convertToLlm`. Nhờ đó host có thể chọn những thông điệp cần cho lượt tiếp, rồi mới chuyển sang định dạng gửi provider. Thứ tự này là cơ chế mở rộng. Ngân sách và cách lựa chọn dữ liệu do ứng dụng quyết định. [Luồng thông điệp](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/agent/README.md) · [Thứ tự hai lời gọi](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/agent/src/agent-loop.ts#L400)

**Áp dụng và ví dụ.** V0.5 giữ bằng chứng ở Core. Với Map lớn, adapter gửi số đếm cùng mẫu cạnh có chiều rõ ràng và báo khi phải rút gọn. Với truy xuất được người dùng bật, ghi chú chỉ xuất hiện ở lượt tổng hợp. Mỗi đoạn tối đa 320 byte UTF-8, tối đa hai ghi chú trong ngân sách truy xuất 1.152 byte. Core ánh xạ số tham chiếu ngắn sang UUID và nguồn. Ưu tiên dữ kiện của checkout hiện tại khi một ghi chú lịch sử mô tả checkout khác. [Chuẩn bị request](../../models/ollama-backend.mjs) · [Truy xuất](../../core/knowledge/search.mjs) · [Tham chiếu của Core](../../core/agent.mjs)

**Điều kiện và giới hạn.** Với Qwen3 4B trên i5-1235U và RAM 16 GB, ngân sách lượt là 4.096 token, dành 256 token cho đầu ra và 512 cho template. Trần 3.328 byte phần chữ là ước lượng bảo thủ riêng cho tokenizer đã đối chiếu. Đo token từ Ollama và RSS riêng cho tiến trình Node và runner. Runner từng báo khoảng 3,19 GB, còn peak RSS 58,4 MiB trong phép đo truy xuất V0.5 thuộc tiến trình Node. Hai số đo khác tiến trình và phiên đo. [Số đo và điều kiện](../../DEVLOG.md)

**Thực nghiệm và cách kiểm chứng.** Cùng tác vụ Map trên p-limit, thêm một ghi chú làm tổng prompt qua hai lượt tăng từ 318 lên 439 token và thời gian từ 24,911 lên 33,438 giây. Hai lượt trả cùng dữ kiện. Mỗi cấu hình chỉ có một lần chạy. Một giả thuyết đáng kiểm định là ghi chú chỉ có ích khi bổ sung được cách giải thích còn thiếu. So có và không có ghi chú trên cùng repo với thứ tự chạy đảo chiều, gồm ghi chú hữu ích, trùng, hết hạn và ngoài chủ đề. Chấm đúng dữ kiện, đúng nguồn, tỷ lệ trả rỗng, token thực và độ trễ. [Đối chứng V0.5](../../DEVLOG.md) · [Fixture rút gọn](../../tests/ollama-backend.test.mjs)

> Với context 4096 token, giữ số đếm và cờ giới hạn, rút gọn ví dụ trước khi gửi Qwen và chỉ thêm ghi chú có nguồn nếu còn ngân sách, rồi đối chiếu token thực của Ollama.
