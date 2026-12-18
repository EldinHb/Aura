//! Shared parsing for provider errors. Only feed this error text, never a
//! transcript or a tool result that could be discussing someone else's quota.
use crate::{Event, ProviderKind};
use chrono::{DateTime, Duration, Local, NaiveDate, NaiveTime, TimeZone, Utc};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub fn hard_limit(message: &str) -> bool {
    static HARD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:usageLimitExceeded|usage_limit_reached|insufficient_quota|",
            r"(?:usage limit|quota|5-hour limit|weekly limit|session limit) ",
            r"(?:has been |is )?(?:reached|exceeded|exhausted)|",
            r"(?:hit|reached|exceeded) (?:your |the )?(?:usage limit|quota|5-hour limit|",
            r"weekly limit|session limit|monthly spend limit|opus limit|sonnet limit|",
            r"fable limit|usage credit limit)|hit your limit\s*[∙·.]?\s*resets|out of usage credits)\b"
        )).unwrap()
    });
    // Some ACP adapters call the per-minute request rate a quota.
    let lower = message.to_ascii_lowercase();
    if lower.contains("per minute") || lower.contains("per second") {
        return false;
    }
    HARD.is_match(message)
}

pub fn reached(
    id: &str,
    provider: ProviderKind,
    message: &str,
    reset: Option<DateTime<Utc>>,
) -> Event {
    let now = crate::now();
    Event::UsageLimitReached {
        session_id: id.into(),
        provider,
        // Aura starts each CLI with the daemon's login. ACP is scoped
        // further by the agent id on the session.
        account_key: "default".into(),
        resets_at: reset
            .filter(|t| *t > now)
            .or_else(|| from_message(message, now)),
        raw_message: message.into(),
    }
}

pub fn structured_reset(value: &Value) -> Option<DateTime<Utc>> {
    let now = crate::now();
    ["resetsAt", "resets_at"]
        .into_iter()
        .find_map(|k| DateTime::from_timestamp(value[k].as_i64()?, 0).filter(|t| *t > now))
        .or_else(|| {
            let secs = value["resetsInSeconds"].as_i64().filter(|s| *s > 0)?;
            now.checked_add_signed(Duration::try_seconds(secs)?)
        })
}

fn from_message(message: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if let Some((_, stamp)) = message.split_once("usage limit reached|") {
        return DateTime::from_timestamp(stamp.trim().parse().ok()?, 0).filter(|t| *t > now);
    }
    static REL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:try again|resets?) in\s+",
            r"(?:(\d+)\s*d(?:ays?)?\s*)?",
            r"(?:(\d+)\s*h(?:ours?)?\s*)?",
            r"(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?",
            r"(?:(\d+)\s*s(?:econds?)?)?\b"
        ))
        .unwrap()
    });
    if let Some(c) = REL.captures(message) {
        let n = |i| {
            c.get(i)
                .and_then(|v| v.as_str().parse::<u32>().ok())
                .unwrap_or_default() as i64
        };
        let secs = n(1) * 86400 + n(2) * 3600 + n(3) * 60 + n(4);
        if secs > 0 {
            return now.checked_add_signed(Duration::try_seconds(secs)?);
        }
    }
    static CLOCK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:try again at|resets?(?: at)?)\s+",
            r"(?:([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4})\s+)?)?",
            r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?:\s*\(([^)]+)\))?"
        ))
        .unwrap()
    });
    let c = CLOCK.captures(message)?;
    let mut hour = c[4].parse::<u32>().ok()?;
    if let Some(period) = c.get(6) {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12
            + if period.as_str().eq_ignore_ascii_case("pm") {
                12
            } else {
                0
            };
    } else if c.get(5).is_none() {
        return None;
    }
    let time =
        NaiveTime::from_hms_opt(hour, c.get(5).map_or("00", |m| m.as_str()).parse().ok()?, 0)?;
    let date = c
        .get(1)
        .map(|m| (m.as_str(), &c[2], c.get(3).map(|m| m.as_str())));
    match c.get(7) {
        Some(zone) => next(
            zone.as_str().parse::<chrono_tz::Tz>().ok()?,
            now,
            date,
            time,
        ),
        None => next(Local, now, date, time),
    }
}

fn next<T: TimeZone>(
    zone: T,
    now: DateTime<Utc>,
    date: Option<(&str, &str, Option<&str>)>,
    time: NaiveTime,
) -> Option<DateTime<Utc>> {
    use chrono::Datelike;
    let today = now.with_timezone(&zone).date_naive();
    let mut day = today;
    if let Some((month, d, year)) = date {
        let y = year.map_or(Some(today.year()), |y| y.parse().ok())?;
        let date = format!("{month} {d} {y}");
        day = NaiveDate::parse_from_str(&date, "%B %d %Y")
            .or_else(|_| NaiveDate::parse_from_str(&date, "%b %d %Y"))
            .ok()?;
        if year.is_none() && day < today {
            day = day.with_year(y + 1)?;
        }
    }
    if date.is_none() && time <= now.with_timezone(&zone).time() {
        day = today.succ_opt()?;
    }
    let local = day.and_time(time);
    let at = zone
        .from_local_datetime(&local)
        .latest()
        // In the spring DST gap, keep the minutes and advance one hour.
        .or_else(|| {
            zone.from_local_datetime(&local.checked_add_signed(Duration::hours(1))?)
                .latest()
        })?
        .with_timezone(&Utc);
    (at > now).then_some(at)
}

#[test]
fn cli_reset_clocks() {
    let now = "2026-07-14T10:00:00Z".parse().unwrap();
    let at = |s| from_message(s, now).unwrap();
    assert_eq!(
        at("5-hour limit reached ∙ resets 3pm (Europe/Amsterdam)"),
        now + Duration::hours(3)
    );
    assert_eq!(
        at("Claude AI usage limit reached|1784026800").timestamp(),
        1784026800
    );
    assert_eq!(
        at("You’ve hit your usage limit. Try again at Jul 14, 2026 1:15 PM (UTC)."),
        now + Duration::minutes(195)
    );
    assert_eq!(
        at("Quota exceeded. Try again in 2h 13m"),
        now + Duration::minutes(133)
    );
    assert_eq!(at("try again in 15 mins"), now + Duration::minutes(15));
    assert!(!hard_limit(
        "429 rate_limit_error: overloaded, try again in 1m"
    ));
    assert!(from_message("resets 3pm (unknown)", now).is_none());
}
