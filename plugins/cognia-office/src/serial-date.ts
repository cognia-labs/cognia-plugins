/** Excel uses wall time. Calendar values without an offset keep their date on every device. */
const EPOCH_UTC = Date.UTC(1899, 11, 30)
const DAY_MS = 86_400_000

function serialFromWallTime(ms: number): number {
  const days = (ms - EPOCH_UTC) / DAY_MS
  // The 1900 date system reserves 60 for the fictitious 1900-02-29.
  return days < 61 ? days - 1 : days
}

export function dateToSerial(date: Date): number {
  return serialFromWallTime(
    Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds()
    )
  )
}

export function dateCellSerial(value: string): number {
  if (/^\d{4}-\d\d-\d\d$/.test(value)) return serialFromWallTime(Date.parse(value))
  if (/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(value)) return serialFromWallTime(Date.parse(value + "Z"))
  return dateToSerial(new Date(value))
}

export function calendarValue(date: Date): string {
  return date.toISOString().replace(/(?:T00:00:00\.000)?Z$/, "")
}

export function serialToCalendar(serial: number): Date {
  const days = serial < 60 ? serial + 1 : serial
  return new Date(EPOCH_UTC + Math.round(days * DAY_MS))
}

/** The local-time Date a serial names; the inverse of `dateToSerial`. */
export function serialToDate(serial: number): Date {
  const utc = serialToCalendar(serial)
  return new Date(
    utc.getUTCFullYear(),
    utc.getUTCMonth(),
    utc.getUTCDate(),
    utc.getUTCHours(),
    utc.getUTCMinutes(),
    utc.getUTCSeconds(),
    utc.getUTCMilliseconds()
  )
}
