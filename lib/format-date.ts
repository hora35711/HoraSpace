// 统一日期/时间格式化：所有页面共用，按本地时区输出，禁止直接 slice ISO 字符串。
export const DATE_FORMAT_STORAGE_KEY = "hora_date_format"

// 自然日直接保留年月日，避免 ISO 日期在西半球显示为前一天。

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso).slice(0, 10)

  const naturalDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  const year = naturalDay?.[1] ?? String(date.getFullYear())
  const month = naturalDay?.[2] ?? String(date.getMonth() + 1).padStart(2, "0")
  const day = naturalDay?.[3] ?? String(date.getDate()).padStart(2, "0")
  const preference = typeof window === "undefined" ? null : window.localStorage.getItem(DATE_FORMAT_STORAGE_KEY)
  if (preference === "MM/DD/YYYY") return `${month}/${day}/${year}`
  if (preference === "DD/MM/YYYY") return `${day}/${month}/${year}`
  return `${year}-${month}-${day}`
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)

  const hours = `${date.getHours()}`.padStart(2, "0")
  const minutes = `${date.getMinutes()}`.padStart(2, "0")
  return `${formatDate(iso)} ${hours}:${minutes}`
}


// 表单保留自然日字符串，用统一规则比较开始、计划结束和完成日期。
export function getDateRangeError(dates: { startedAt?: string | null; dueAt?: string | null; completedAt?: string | null }) {
  if (!dates.startedAt) return null
  if (dates.dueAt && dates.dueAt < dates.startedAt) return "计划结束日期不能早于开始日期。"
  if (dates.completedAt && dates.completedAt < dates.startedAt) return "完成日期不能早于开始日期。"
  return null
}
