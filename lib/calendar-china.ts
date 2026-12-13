// 国务院办公厅年度放假调休通知，按公历日期保存，未公布年份不推算。
// 2025: https://www.gov.cn/zhengce/zhengceku/202411/content_6986383.htm
// 2026: https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
// 2027: https://www.gov.cn/zhengce/content/202611/content_7085101.htm
const holidays: Record<number, { rest: Array<[string, string, string]>; work: string[] }> = {
  2025: {
    rest: [
      ["01-01", "01-01", "元旦"], ["01-28", "02-04", "春节"], ["04-04", "04-06", "清明节"],
      ["05-01", "05-05", "劳动节"], ["05-31", "06-02", "端午节"], ["10-01", "10-08", "国庆节、中秋节"],
    ],
    work: ["01-26", "02-08", "04-27", "09-28", "10-11"],
  },
  2026: {
    rest: [
      ["01-01", "01-03", "元旦"], ["02-15", "02-23", "春节"], ["04-04", "04-06", "清明节"],
      ["05-01", "05-05", "劳动节"], ["06-19", "06-21", "端午节"], ["09-25", "09-27", "中秋节"],
      ["10-01", "10-07", "国庆节"],
    ],
    work: ["01-04", "02-14", "02-28", "05-09", "09-20", "10-10"],
  },
  2027: {
    rest: [
      ["01-01", "01-03", "元旦"], ["02-05", "02-13", "春节"], ["04-03", "04-05", "清明节"],
      ["05-01", "05-05", "劳动节"], ["06-09", "06-09", "端午节"], ["09-15", "09-15", "中秋节"],
      ["10-01", "10-07", "国庆节"],
    ],
    work: ["01-31", "02-14", "05-08", "09-26", "10-09"],
  },
};

// 香港天文台公历与农历日期对照表（UTC+8），每月依次列出两个节气。
// https://www.hko.gov.hk/en/gts/time/conversion.htm
const terms = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨", "立夏", "小满", "芒种", "夏至",
  "小暑", "大暑", "立秋", "处暑", "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
];
const termDays: Record<number, number[]> = {
  2025: [5, 20, 3, 18, 5, 20, 4, 20, 5, 21, 5, 21, 7, 22, 7, 23, 7, 23, 8, 23, 7, 22, 7, 21],
  2026: [5, 20, 4, 18, 5, 20, 5, 20, 5, 21, 5, 21, 7, 23, 7, 23, 7, 23, 8, 23, 7, 22, 7, 22],
  2027: [5, 20, 4, 19, 6, 21, 5, 20, 6, 21, 6, 21, 7, 23, 8, 23, 8, 23, 8, 23, 7, 22, 7, 22],
};

export type SchoolBreakRange = {
  /** MM-DD，如 "01-12" */
  winterStart?: string;
  /** MM-DD，如 "02-25" */
  winterEnd?: string;
  /** MM-DD，如 "07-05" */
  summerStart?: string;
  /** MM-DD，如 "08-31" */
  summerEnd?: string;
};

export type RealCalendarDayType =
  | "legal_holiday"
  | "makeup_workday"
  | "weekend"
  | "workday";

export type RealCalendarDayContext = {
  iso: string;
  weekdayLabel: string;
  isWeekend: boolean;
  dayType: RealCalendarDayType;
  dayTypeLabel: string;
  holidayName?: string;
  isMakeupWorkday: boolean;
  solarTerm?: string;
  schoolBreak?: "winter" | "summer";
  schoolBreakLabel?: string;
  /** 给 LLM 提示词用的单行自然中文说明 */
  summaryText: string;
};

// 按常见中国大中小学规律推算默认寒暑假（寒假锚定当年春节前后，暑假默认 7月5日–8月31日）
const defaultSchoolBreaksByYear: Record<number, { winter: [string, string]; summer: [string, string] }> = {
  2025: { winter: ["01-13", "02-16"], summer: ["07-05", "08-31"] },
  2026: { winter: ["01-24", "03-01"], summer: ["07-05", "08-31"] },
  2027: { winter: ["01-18", "02-21"], summer: ["07-05", "08-31"] },
};

const WEEKDAY_CN_FULL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function isMonthDayInRange(md: string, start: string, end: string): boolean {
  if (!/^\d{2}-\d{2}$/.test(start) || !/^\d{2}-\d{2}$/.test(end)) return false;
  if (start <= end) return md >= start && md <= end;
  // 跨年区间（例如 12-25 ~ 02-10）
  return md >= start || md <= end;
}

export function getSchoolBreakForDate(
  iso: string,
  customRange?: SchoolBreakRange | null,
): "winter" | "summer" | undefined {
  const [year] = iso.split("-").map(Number);
  const md = iso.slice(5);
  const fallback = defaultSchoolBreaksByYear[year] ?? {
    winter: ["01-15", "02-20"] as [string, string],
    summer: ["07-05", "08-31"] as [string, string],
  };
  const winterStart = customRange?.winterStart?.trim() || fallback.winter[0];
  const winterEnd = customRange?.winterEnd?.trim() || fallback.winter[1];
  const summerStart = customRange?.summerStart?.trim() || fallback.summer[0];
  const summerEnd = customRange?.summerEnd?.trim() || fallback.summer[1];

  if (isMonthDayInRange(md, winterStart, winterEnd)) return "winter";
  if (isMonthDayInRange(md, summerStart, summerEnd)) return "summer";
  return undefined;
}

export function getChinaCalendarMark(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  const monthDay = iso.slice(5);
  const schedule = holidays[year];
  const holiday = schedule?.rest.find(([from, to]) => from <= monthDay && monthDay <= to)?.[2];
  const work = schedule?.work.includes(monthDay);
  const first = (month - 1) * 2;
  const days = termDays[year];
  const solarTerm = days?.[first] === day ? terms[first] : days?.[first + 1] === day ? terms[first + 1] : undefined;
  return {
    badge: holiday ? "休" : work ? "班" : undefined,
    label: solarTerm || (holiday === "国庆节、中秋节" ? (day === 6 ? "中秋节" : "国庆节") : holiday),
    description: [holiday && `${holiday}放假`, work && "调休补班", solarTerm].filter(Boolean).join(" · "),
  };
}

/**
 * 获取某一天完整的现实日历语义：工作日/周末/法定节假日/调休补班/二十四节气/寒暑假。
 */
export function getRealCalendarDayContext(
  iso: string,
  options?: {
    includeSchoolBreak?: boolean;
    schoolBreakRange?: SchoolBreakRange | null;
  },
): RealCalendarDayContext {
  const [year, month, day] = iso.split("-").map(Number);
  const dateObj = new Date(year, (month || 1) - 1, day || 1);
  const dow = dateObj.getDay();
  const weekdayLabel = WEEKDAY_CN_FULL[dow] || "周一";
  const isWeekend = dow === 0 || dow === 6;

  const monthDay = iso.slice(5);
  const schedule = holidays[year];
  const holidayName = schedule?.rest.find(([from, to]) => from <= monthDay && monthDay <= to)?.[2];
  const isMakeupWorkday = Boolean(schedule?.work.includes(monthDay));
  const mark = getChinaCalendarMark(iso);
  const solarTerm = mark.label && terms.includes(mark.label) ? mark.label : undefined;

  let dayType: RealCalendarDayType;
  let dayTypeLabel: string;
  if (holidayName) {
    dayType = "legal_holiday";
    dayTypeLabel = `法定节假日（${holidayName}放假）`;
  } else if (isMakeupWorkday) {
    dayType = "makeup_workday";
    dayTypeLabel = "调休补班工作日";
  } else if (isWeekend) {
    dayType = "weekend";
    dayTypeLabel = "周末休息日";
  } else {
    dayType = "workday";
    dayTypeLabel = "普通工作日";
  }

  const schoolBreak = options?.includeSchoolBreak !== false
    ? getSchoolBreakForDate(iso, options?.schoolBreakRange)
    : undefined;
  const schoolBreakLabel = schoolBreak === "winter" ? "寒假期间" : schoolBreak === "summer" ? "暑假期间" : undefined;

  const tags = [dayTypeLabel, schoolBreakLabel, solarTerm ? `节气：${solarTerm}` : undefined].filter(Boolean);
  return {
    iso,
    weekdayLabel,
    isWeekend,
    dayType,
    dayTypeLabel,
    holidayName,
    isMakeupWorkday,
    solarTerm,
    schoolBreak,
    schoolBreakLabel,
    summaryText: `${iso} ${weekdayLabel}【${tags.join("｜")}】`,
  };
}
