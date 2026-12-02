import assert from "node:assert/strict"
import test from "node:test"
import { formatDate, formatDateTime, getDateRangeError, DATE_FORMAT_STORAGE_KEY } from "../lib/format-date.ts"

// 使用美洲时区验证自然日不会被 UTC 解析成前一天。
process.env.TZ = "America/Los_Angeles"

test("自然日保留年月日，时间戳使用设备时区", () => {
  assert.equal(formatDate("2026-11-29"), "2026-11-29")
  assert.equal(formatDateTime("2026-11-29T02:03:00Z"), "2026-11-28 18:03")
})

test("日期格式使用当前用户偏好", () => {
  let preference = "MM/DD/YYYY"
  globalThis.window = { localStorage: { getItem: (key) => key === DATE_FORMAT_STORAGE_KEY ? preference : null } }
  try {
    assert.equal(formatDate("2026-11-29"), "11/29/2026")
    preference = "DD/MM/YYYY"
    assert.equal(formatDateTime("2026-11-29T02:03:00Z"), "28/11/2026 18:03")
  } finally {
    delete globalThis.window
  }
})

// 自然日的合法顺序与设备时区无关，开始和结束可以为同一天。
test("校验任务和项目日期范围", () => {
  assert.equal(getDateRangeError({ startedAt: "2026-11-29", dueAt: "2026-11-29" }), null)
  assert.match(getDateRangeError({ startedAt: "2026-11-29", dueAt: "2026-11-28" }), /计划结束/)
  assert.match(getDateRangeError({ startedAt: "2026-11-29", completedAt: "2026-11-28" }), /完成日期/)
})
