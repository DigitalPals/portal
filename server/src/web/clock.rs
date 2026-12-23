//! A moment to count from, that nobody can set back.
//!
//! The lock and a confirmation depend on how long ago something was, also after the
//! server was restarted. The clock alone can't tell: somebody can set it, and a small
//! computer without a battery starts with an old time. The kernel also counts the
//! seconds since the computer started, sleep included, and that count can't be
//! changed. It does stand still while a virtual machine is paused, and then the clock
//! knows better. So both are written down, and the one that says that more time has
//! passed counts.
//!
//! After a restart of the computer the count begins again. Then nobody can tell how
//! long ago it was, and whoever asks has to take that as a no.
use super::*;
use std::sync::LazyLock;

/// Another one after every start of the computer. When it can't be read, every start
/// of the server counts as one.
static BOOT: LazyLock<String> = LazyLock::new(|| {
    fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map(|id| id.trim().to_string())
        .ok()
        .filter(|id| !id.is_empty() && !id.contains(' '))
        .unwrap_or_else(|| Uuid::new_v4().to_string())
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Moment {
    pub(super) time: DateTime<Utc>,
    /// Seconds since the computer started.
    count: i64,
    boot: String,
}

impl Moment {
    pub(super) fn now() -> Self {
        let mut count = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // Not /proc/uptime: containers can show their own start there.
        let known = unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut count) } == 0;
        Self {
            time: Utc::now(),
            count: if known { count.tv_sec } else { -1 },
            boot: BOOT.clone(),
        }
    }

    /// `None` for anything that [`Self::to_string`] did not write.
    pub(super) fn parse(text: &str) -> Option<Self> {
        let mut parts = text.split(' ');
        let (time, count, boot) = (parts.next()?, parts.next()?, parts.next()?);
        Some(Self {
            time: DateTime::parse_from_rfc3339(time).ok()?.to_utc(),
            count: count.parse().ok()?,
            boot: boot.to_string(),
        })
        .filter(|_| parts.next().is_none())
    }

    /// How many seconds have passed, or `None` when nobody can tell.
    pub(super) fn seconds_until(&self, now: &Self) -> Option<i64> {
        let counted = now.count - self.count;
        if self.boot != now.boot || self.count < 0 || counted < 0 {
            return None;
        }
        Some(counted.max((now.time - self.time).num_seconds()))
    }

    #[cfg(test)]
    pub(super) fn later(&self, by: ChronoDuration) -> Self {
        Self {
            time: self.time + by,
            count: self.count + by.num_seconds(),
            boot: self.boot.clone(),
        }
    }
}

/// How the database keeps it.
impl std::fmt::Display for Moment {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self { time, count, boot } = self;
        write!(out, "{} {count} {boot}", time.to_rfc3339())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3600;

    /// Far enough from the start of the computer to go back in the tests.
    fn moment() -> Moment {
        Moment {
            count: 100 * HOUR,
            ..Moment::now()
        }
    }

    #[test]
    fn the_same_moment_comes_out_of_the_database() {
        let now = Moment::now();
        assert!(now.count > 0);
        assert_eq!(Moment::parse(&now.to_string()), Some(now.clone()));
        let later = now.later(ChronoDuration::hours(1));
        assert_eq!(now.seconds_until(&later), Some(HOUR));
        for damaged in [
            "",
            "yesterday",
            "2026-12-22T20:00:00Z",
            "2026-12-22T20:00:00Z 12",
            "2026-12-22T20:00:00Z twelve boot",
            "2026-12-22T20:00:00Z 12 boot more",
        ] {
            assert_eq!(Moment::parse(damaged), None, "{damaged}");
        }
    }

    #[test]
    fn a_clock_that_jumps_never_makes_it_shorter() {
        let start = moment();
        let after = |clock: i64, count: i64| {
            let now = Moment {
                time: start.time + ChronoDuration::seconds(clock),
                count: start.count + count,
                boot: start.boot.clone(),
            };
            start.seconds_until(&now)
        };
        assert_eq!(after(HOUR, HOUR), Some(HOUR));
        // Set back, also to before the start.
        assert_eq!(after(60, HOUR), Some(HOUR));
        assert_eq!(after(-1000 * HOUR, HOUR), Some(HOUR));
        // A paused virtual machine, or somebody set the clock ahead.
        assert_eq!(after(8 * HOUR, 60), Some(8 * HOUR));
    }

    #[test]
    fn nobody_can_tell_after_a_restart_of_the_computer() {
        let start = moment();
        let restarted = Moment {
            boot: "another".into(),
            ..start.later(ChronoDuration::minutes(1))
        };
        assert_eq!(start.seconds_until(&restarted), None);
        // Without a new ID the count gives it away, and an unknown count is no count.
        for count in [10, -1] {
            let now = Moment {
                count,
                ..start.clone()
            };
            assert_eq!(start.seconds_until(&now), None);
            assert_eq!(now.seconds_until(&start).is_none(), count < 0);
        }
    }
}
