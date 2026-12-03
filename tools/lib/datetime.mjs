// Calendar operations shared by the digest and runs pane.
export function shiftDate(date, days) {
	return Temporal.PlainDate.from(date).add({ days }).toString()
}

export function tzParts(isoOrMs, tz) {
	const instant = typeof isoOrMs === "number"
		? Temporal.Instant.fromEpochMilliseconds(isoOrMs)
		: Temporal.Instant.from(isoOrMs)
	const time = instant.toZonedDateTimeISO(tz)
	return { minutesOfDay: time.hour * 60 + time.minute, localDate: time.toPlainDate().toString() }
}
