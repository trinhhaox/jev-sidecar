# Jev Sidecar

**Unified Jev System-One MCP Sidecar for Antigravity & Claude Code** — policy-aware tool/skill/subagent routing, multi-step planning, mixed `Choice` / `Score` / `Noul` guardrails, and verbatim context compaction in one lightweight TypeScript server.

**Bộ trợ lý quyết định System-One (MCP Sidecar) chạy Jev cho Antigravity & Claude Code** — định tuyến tool/skill/subagent có kiểm soát chính sách, lập kế hoạch đa bước, đánh giá hỗn hợp `Choice` / `Score` / `Noul` trong 1 round-trip và nén ngữ cảnh nguyên văn không tóm tắt mất dữ liệu.

[English](#english) · [Tiếng Việt](#tiếng-việt)

---

<a id="english"></a>

## English

### Why Jev Sidecar

Modern coding agents waste reasoning tokens and latency asking large LLMs repetitive System-One questions: *"Which of these 100+ skills/tools should run next?"*, *"Is this operation destructive?"*, or *"Which stale tool outputs can be pruned without losing exact file paths and errors?"*

**Jev Sidecar** combines the core ideas of **JevRouter** (routing + policy), **fast-jev-compaction** (verbatim `Noul` compaction), and **jev-ultrafast** (single-round-trip speculative fan-out) into one zero-bloat MCP Server + CLI + Skill bundle:

- **Jev owns probabilities; Jev Sidecar owns policy & safety.** Decision-only by default — never executes tools implicitly.
- **2-Stage Coarse → Fine Top-K routing** automatically activates when candidate sets exceed 32 (e.g. 100+ skills/MCP tools).
- **Policy-filtered Beam Search** filters disallowed/unpermitted candidates *before* searching multi-step sequences.
- **Verbatim Context Compaction (7-stage `fitState`)** preserves 100% of user/assistant text, attaches 150-char head previews of tool results so Jev never guesses blind, uses a Unicode/Vietnamese-aware token estimator, caps concurrency, and reads Antigravity & Claude Code JSONL transcripts directly.
- **Multi-provider auto-detection:** `TYPESAFE_API_KEY` / `JEV_API_KEY` → `OPENROUTER_API_KEY` → offline `demo` mode.
- **Closed-loop observability:** Append-only receipts in `.jev-sidecar/` (`decisions`, `plans`, `compactions`, `outcomes`) + local read-only dashboard.

### Architecture

```text
Antigravity / Claude Code / Custom Agent
   │ MCP stdio (2024-11-05 .. 2025-11-25) or CLI
   ▼
Jev Sidecar (TypeScript, Node.js >= 20, 1 runtime dependency: yaml)
   ├─ jev_route          Single-step & 2-stage Top-K routing + fail-closed policy
   ├─ jev_plan           Serial / Batch (policy-filtered beam) / Decompose (EN/VI/ZH)
   ├─ jev_evaluate       Mixed Choice + Score + Noul in 1 round-trip
   ├─ jev_compact        7-stage verbatim compaction (messages[] or transcript.jsonl)
   ├─ jev_capabilities   Read-only discovery for Skills, CLIs, and stdio MCP servers
   └─ jev_report_outcome Record real execution outcomes (succeeded / failed / re_ran)
   │
   ▼
TypeSafe Jev API  │  OpenRouter Decisions API  │  Offline Demo Provider
```

### Measured Live Latency (`jev-1.14.0` via MCP stdio)

| Operation | Measured Latency | Observed Output |
|---|---:|---|
| `jev_evaluate` (3 mixed primitives: `Noul` + `Score` + `Choice`) | **~268 ms** | 1 round-trip guardrail + risk score + action choice |
| `jev_compact` (verbatim compaction with head previews) | **~340 ms** | ~89.9% char reduction (5,022 → 509 chars), 100% text kept |
| `jev_route` (2-stage Top-K across **105 discovered skills**) | **~2.1 s** | Coarse → Fine selection with full raw stage provenance |
| `jev_report_outcome` (local append-only receipt) | **~19 ms** | Persisted to `.jev-sidecar/outcomes/` |

### Quick Start

```bash
git clone https://github.com/trinhhaox/jev-sidecar.git
cd jev-sidecar
npm install
npm run build
npm run test:src
```

Set either `TYPESAFE_API_KEY` (official TypeSafe API) or `OPENROUTER_API_KEY` (OpenRouter Decisions), or omit both to test offline with the labelled `demo` provider.

```bash
# Check environment & provider resolution
node ./bin/jev-sidecar.mjs doctor

# Discover local skills into the shared registry
node ./bin/jev-sidecar.mjs discover --skills ~/.gemini/config/skills --overwrite

# Print ready-to-paste MCP snippets for Antigravity & Claude Code
node ./bin/jev-sidecar.mjs config

# Launch the local read-only dashboard
node ./bin/jev-sidecar.mjs dashboard --port 8789
```

### Connect to Antigravity & Claude Code

1. **Antigravity:** Add `"jev-sidecar"` from [`mcp.example.json`](mcp.example.json) into `~/.gemini/config/mcp_config.json` (set `JEV_SIDECAR_DIR` to share one registry across workspaces). Place the skill at `.agents/skills/jev-sidecar/SKILL.md`.
2. **Claude Code:**
   ```bash
   claude mcp add -s user jev-sidecar -- node /abs/path/to/jev-sidecar/bin/jev-sidecar.mjs serve-mcp --provider auto --data-dir /abs/path/to/jev-sidecar/.jev-sidecar
   mkdir -p ~/.claude/skills/jev-sidecar
   cp skills/jev-sidecar/SKILL.md ~/.claude/skills/jev-sidecar/SKILL.md
   ```

### Environment Variables

| Variable | Description |
|---|---|
| `TYPESAFE_API_KEY` / `JEV_API_KEY` | Official TypeSafe System One API key (highest priority in `auto` mode) |
| `OPENROUTER_API_KEY` | OpenRouter Decisions API key (used if TypeSafe key is absent) |
| `JEV_SIDECAR_PROVIDER` | Force `auto`, `typesafe`, `openrouter`, or `demo` |
| `JEV_SIDECAR_DIR` | Shared data directory for capabilities, policy, and receipts (overrides `./.jev-sidecar`) |
| `JEV_API_URL` | Custom HTTPS (or loopback HTTP) endpoint override |
| `JEV_MODEL` | Override default model (`jev-latest` or `~typesafe/jev-latest`) |

---

<a id="tiếng-việt"></a>

## Tiếng Việt

### Vì sao cần Jev Sidecar?

Các AI coding agent thường lãng phí rất nhiều token suy luận và độ trễ chỉ để hỏi LLM lớn những câu hỏi mang tính phản xạ (System One): *"Trong hơn 100 skills/tools này nên gọi cái nào tiếp theo?"*, *"Lệnh này có nguy hiểm phá dữ liệu không?"*, hay *"Những output tool cũ nào có thể xóa bớt mà không làm mất đường dẫn file và mã lỗi?"*

**Jev Sidecar** kết hợp tinh hoa từ 3 dự án **JevRouter** (định tuyến + kiểm soát chính sách), **fast-jev-compaction** (nén ngữ cảnh nguyên văn bằng `Noul`), và **jev-ultrafast** (gọi song song 1 round-trip) vào một MCP Server + CLI + Skill siêu nhẹ bằng TypeScript:

- **Jev nắm xác suất; Jev Sidecar nắm chính sách & an toàn:** Mặc định chỉ ra quyết định (`decision_only`), không bao giờ tự ý thực thi công cụ ngầm.
- **Định tuyến 2 tầng (Coarse → Fine Top-K):** Tự động kích hoạt khi danh mục vượt quá 32 năng lực (phù hợp với môi trường có 100+ skills/MCP tools).
- **Beam Search đã lọc chính sách:** Lọc bỏ các công cụ bị cấm hoặc thiếu quyền *trước* khi tìm chuỗi tối ưu nhiều bước.
- **Nén ngữ cảnh nguyên văn 7 tầng (`fitState`):** Giữ nguyên văn 100% tin nhắn của User và Assistant; đính kèm 150 ký tự đầu của `tool_result` để Jev không đoán mò; hỗ trợ ước lượng token cho tiếng Việt/Unicode; giới hạn concurrency và đọc trực tiếp file `transcript.jsonl` của Antigravity & Claude Code.
- **Tự động nhận diện Provider:** `TYPESAFE_API_KEY` / `JEV_API_KEY` → `OPENROUTER_API_KEY` → chế độ `demo` offline.
- **Khép kín vòng phản hồi & kiểm toán:** Lưu biên lai bất biến (append-only) tại `.jev-sidecar/` (`decisions`, `plans`, `compactions`, `outcomes`) kèm Dashboard cục bộ.

### 6 MCP Tools tích hợp

| Tool | Chức năng |
|---|---|
| `jev_route` | Định tuyến 1 bước (1 tầng hoặc 2 tầng Top-K) kèm kiểm tra quyền, rủi ro, xác nhận và `input_schema` |
| `jev_plan` | Lập kế hoạch đa bước (`serial`, `batch` + policy-filtered `beam`, `decompose` hỗ trợ tiếng Việt/Anh/Trung, `group_by`) |
| `jev_evaluate` | Gọi hỗn hợp `Choice` + `Score` + `Noul` trong **1 round-trip duy nhất** (guardrail + chấm điểm rủi ro + chọn hành động) |
| `jev_compact` | Nén ngữ cảnh nguyên văn từ mảng `messages[]` hoặc đường dẫn `transcript_path` (`.json`/`.jsonl`) |
| `jev_capabilities` | Liệt kê và quét tự động Skills (`SKILL.md`), CLI (`--help`) và stdio MCP server (hỗ trợ đa phiên bản giao thức MCP) |
| `jev_report_outcome` | Ghi ngược kết quả thực thi thực tế (`succeeded` / `failed` / `re_ran`) vào biên lai và Dashboard |

### Cài đặt nhanh

```bash
git clone https://github.com/trinhhaox/jev-sidecar.git
cd jev-sidecar
npm install
npm run build
npm run test:src
```

Thiết lập `TYPESAFE_API_KEY` (TypeSafe chính thức) hoặc `OPENROUTER_API_KEY` (OpenRouter), hoặc để trống để chạy thử hoàn toàn offline bằng `--provider demo`.

```bash
# Kiểm tra môi trường & trạng thái provider
node ./bin/jev-sidecar.mjs doctor

# Quét toàn bộ Skills cục bộ vào registry dùng chung
node ./bin/jev-sidecar.mjs discover --skills ~/.gemini/config/skills --overwrite

# In đoạn cấu hình MCP sẵn sàng cho Antigravity & Claude Code
node ./bin/jev-sidecar.mjs config

# Mở Dashboard thống kê cục bộ (chỉ đọc, không gửi dữ liệu ra ngoài)
node ./bin/jev-sidecar.mjs dashboard --port 8789
```

### Tích hợp vào Antigravity & Claude Code

1. **Antigravity:**
   - Thêm mục `"jev-sidecar"` từ [`mcp.example.json`](mcp.example.json) vào `~/.gemini/config/mcp_config.json` (đặt `JEV_SIDECAR_DIR` trỏ về thư mục `.jev-sidecar` dùng chung).
   - Đặt Skill tại `.agents/skills/jev-sidecar/SKILL.md`.
2. **Claude Code:**
   ```bash
   claude mcp add -s user jev-sidecar -- node /duong-dan/toi/jev-sidecar/bin/jev-sidecar.mjs serve-mcp --provider auto --data-dir /duong-dan/toi/jev-sidecar/.jev-sidecar
   mkdir -p ~/.claude/skills/jev-sidecar
   cp skills/jev-sidecar/SKILL.md ~/.claude/skills/jev-sidecar/SKILL.md
   ```

> **Mẹo dùng với tiếng Việt:** Vì Jev được huấn luyện chủ yếu trên tiếng Anh, bạn nên viết `request`, `instructions` và `criteria` bằng tiếng Anh ngắn gọn (giữ nguyên tên file, mã lỗi và định danh gốc) để đạt độ chính xác cao nhất.

---

## License

MIT
