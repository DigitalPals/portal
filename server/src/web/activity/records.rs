//! What the programs of one terminal reported with the Program Status Protocol: one record
//! per id, so that a program can also speak for the workers below it.
use super::osc::Report;
use super::*;

/// The protocol asks for room for at least this many. A new one takes the place of the one
/// that was silent for the longest time.
const MAX_RECORDS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Record {
    /// Such as `build/test`; empty for the root record.
    id: String,
    pub(super) state: ProgramState,
    pub(super) kind: Option<Kind>,
    pub(super) progress: Option<u8>,
    app: Option<String>,
    pub(super) title: Option<String>,
    pub(super) message: Option<String>,
    /// When it came into this state.
    pub(super) began: Now,
    /// Counts all reports of the terminal, to know which one is the latest.
    turn: u64,
    /// The owner has looked at the terminal since then.
    pub(super) seen: bool,
    /// The owner got an alert about it.
    pub(super) told: bool,
}

impl Record {
    fn is_below(&self, id: &str) -> bool {
        id.is_empty()
            || self
                .id
                .strip_prefix(id)
                .is_some_and(|rest| rest.starts_with('/'))
    }

    fn is_finished(&self) -> bool {
        matches!(self.state, ProgramState::Done | ProgramState::Error)
    }

    fn is_for_the_owner(&self) -> bool {
        self.state == ProgramState::Blocked || self.is_finished()
    }
}

#[derive(Debug, Default)]
pub(super) struct Records {
    list: Vec<Record>,
    turn: u64,
    /// A program uses the protocol, so its progress bar says nothing new.
    spoken: bool,
}

/// How the owner gets to know about a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Audience {
    /// They look at the terminal right now.
    Looking,
    Away,
    /// It was said before this server started, and nobody knows whether they saw it.
    Past,
}

impl Records {
    pub(super) fn apply(&mut self, report: Report, now: Now, audience: Audience) {
        self.spoken = true;
        let Some(state) = report.state else {
            return self
                .list
                .retain(|record| record.id != report.id && !record.is_below(&report.id));
        };
        self.turn += 1;
        let at = self.list.iter().position(|record| record.id == report.id);
        let old = at.map(|at| self.list.swap_remove(at));
        let same_state = old.as_ref().filter(|old| old.state == state);
        // Another question is news, also when the first one was seen.
        let same = same_state
            .filter(|old| !old.seen || (old.kind == report.kind && old.message == report.message));
        // Work goes on when only its text changes.
        let lasts = match state {
            ProgramState::Working | ProgramState::Idle => same_state,
            _ => same,
        };
        let record = Record {
            state,
            kind: report.kind,
            progress: report.progress,
            app: report.app,
            title: report.title,
            message: report.message,
            began: lasts.map_or(now, |old| old.began),
            turn: self.turn,
            seen: match audience {
                Audience::Looking => true,
                Audience::Away => same.is_some_and(|old| old.seen),
                // What is finished may be seen already. A question is still open.
                Audience::Past => state != ProgramState::Blocked,
            },
            told: audience == Audience::Past || same.is_some_and(|old| old.told),
            id: report.id,
        };
        if self.list.len() >= MAX_RECORDS
            && let Some(oldest) = (0..self.list.len()).min_by_key(|at| self.list[*at].turn)
        {
            self.list.swap_remove(oldest);
        }
        self.list.push(record);
        if audience == Audience::Looking {
            self.seen();
        }
    }

    /// A progress bar (OSC 9;4) counts as work, until a program uses the real thing.
    pub(super) fn progress(&mut self, shown: bool, percent: Option<u8>, now: Now) {
        if self.spoken {
            return;
        }
        let report = Report {
            state: shown.then_some(ProgramState::Working),
            progress: percent,
            ..Default::default()
        };
        self.apply(report, now, Audience::Away);
        self.spoken = false;
    }

    /// The program is gone: its process ended, or the shell shows a prompt again. What it
    /// finished stays until the owner has seen it.
    pub(super) fn program_ended(&mut self) {
        self.list.retain(Record::is_finished);
    }

    pub(super) fn reset(&mut self) {
        *self = Self::default();
    }

    /// The owner looks at the terminal. What was finished is no news from now on: a worker's
    /// result goes, and the program itself is back at its prompt.
    pub(super) fn seen(&mut self) {
        self.list
            .retain(|record| record.id.is_empty() || !record.is_finished());
        for record in &mut self.list {
            if record.is_finished() {
                record.state = ProgramState::Idle;
                record.message = None;
            }
            record.seen = true;
        }
    }

    /// Whether [`Self::seen`] would change anything.
    pub(super) fn has_unseen(&self) -> bool {
        let is_open = |record: &Record| record.state == ProgramState::Blocked && !record.seen;
        self.list
            .iter()
            .any(|record| record.is_finished() || is_open(record))
    }

    /// The one record that says most about the terminal: first what the owner has not seen,
    /// then what needs them, an error, a result, work, and rest.
    pub(super) fn top(&self) -> Option<&Record> {
        self.list.iter().max_by_key(|record| {
            let importance = match record.state {
                ProgramState::Blocked => 5,
                ProgramState::Error => 4,
                // The result of a worker goes to the program that still works with it.
                ProgramState::Done if self.is_below_work(record) => 1,
                ProgramState::Done => 3,
                ProgramState::Working => 2,
                ProgramState::Idle => 0,
            };
            // The latest news first, but for the rest the program before its workers.
            let depth = match record.is_for_the_owner() {
                true => 0,
                false if record.id.is_empty() => 0,
                false => 1 + record.id.matches('/').count(),
            };
            (
                self.is_news(record),
                importance,
                std::cmp::Reverse(depth),
                record.turn,
            )
        })
    }

    pub(super) fn top_mut(&mut self) -> Option<&mut Record> {
        let id = self.top()?.id.clone();
        self.list.iter_mut().find(|record| record.id == id)
    }

    /// Something for the owner that they have not seen.
    pub(super) fn is_news(&self, record: &Record) -> bool {
        record.is_for_the_owner()
            && !record.seen
            && !(record.state == ProgramState::Done && self.is_below_work(record))
    }

    fn is_below_work(&self, record: &Record) -> bool {
        self.list.iter().any(|other| {
            other.state == ProgramState::Working
                && other.id != record.id
                && record.is_below(&other.id)
        })
    }

    /// The program's name, its own or that of the nearest record above it.
    pub(super) fn app<'a>(&'a self, record: &'a Record) -> Option<&'a str> {
        let above = self
            .list
            .iter()
            .filter(|other| other.app.is_some() && record.is_below(&other.id))
            .max_by_key(|other| other.id.len());
        record.app.as_deref().or(above?.app.as_deref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(seconds: u64) -> Now {
        Now {
            clock: Duration::from_secs(seconds),
            at: DateTime::UNIX_EPOCH + Duration::from_secs(seconds),
        }
    }

    fn report(id: &str, state: ProgramState) -> Report {
        Report {
            id: id.into(),
            state: Some(state),
            ..Default::default()
        }
    }

    fn apply(records: &mut Records, reports: impl IntoIterator<Item = Report>) {
        for report in reports {
            records.apply(report, at(0), Audience::Away);
        }
    }

    fn top(records: &Records) -> (&str, ProgramState) {
        let top = records.top().unwrap();
        (&top.id, top.state)
    }

    use ProgramState::*;

    #[test]
    fn what_needs_the_owner_comes_first_then_errors_results_and_work() {
        let mut records = Records::default();
        assert!(records.top().is_none());
        // The program itself is at rest; its workers are not.
        for (id, state) in [
            ("", Idle),
            ("a", Working),
            ("b", Done),
            ("c", Error),
            ("d", Blocked),
        ] {
            apply(&mut records, [report(id, state)]);
            assert_eq!(top(&records), (id, state));
        }
        // Whatever comes later is less important.
        apply(&mut records, [report("e", Done), report("f", Working)]);
        assert_eq!(top(&records), ("d", Blocked));
        // Of two questions the latest.
        apply(&mut records, [report("g", Blocked)]);
        assert_eq!(top(&records), ("g", Blocked));
        // Of all work the program's own.
        let mut records = Records::default();
        apply(
            &mut records,
            [
                report("", Working),
                report("a/b", Working),
                report("a", Working),
            ],
        );
        assert_eq!(top(&records), ("", Working));
    }

    #[test]
    fn the_result_of_a_worker_is_no_news_while_the_program_goes_on() {
        let mut records = Records::default();
        apply(&mut records, [report("", Working), report("a", Done)]);
        assert_eq!(top(&records), ("", Working));
        assert!(!records.is_news(records.top().unwrap()));
        apply(&mut records, [report("", Idle)]);
        assert_eq!(top(&records), ("a", Done));
        assert!(records.is_news(records.top().unwrap()));
        // A worker that fails or asks something does not wait for that.
        for state in [Error, Blocked] {
            apply(&mut records, [report("", Working), report("a/b", state)]);
            assert_eq!(top(&records), ("a/b", state));
        }
    }

    #[test]
    fn a_report_replaces_its_record_and_clearing_takes_all_below_it() {
        let mut records = Records::default();
        let named = Report {
            app: Some("deploy".into()),
            title: Some("Deploy".into()),
            ..report("", Working)
        };
        apply(
            &mut records,
            [
                named,
                report("eu", Working),
                report("eu/west", Blocked),
                report("europe", Error),
            ],
        );
        assert_eq!(records.app(records.top().unwrap()), Some("deploy"));
        let clear = |id: &str| Report {
            id: id.into(),
            ..Default::default()
        };
        apply(&mut records, [clear("eu")]);
        let ids = |records: &Records| {
            records
                .list
                .iter()
                .map(|one| one.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&records), ["", "europe"]);
        apply(&mut records, [report("", Working)]);
        assert_eq!(records.app(records.top().unwrap()), None);
        apply(&mut records, [clear("")]);
        assert!(records.list.is_empty());
    }

    #[test]
    fn the_name_comes_from_the_nearest_record_above() {
        let mut records = Records::default();
        let named = |id: &str, app: &str| Report {
            app: Some(app.into()),
            ..report(id, Idle)
        };
        apply(
            &mut records,
            [
                named("", "root"),
                named("a", "one"),
                report("a/b/c", Blocked),
            ],
        );
        assert_eq!(records.app(records.top().unwrap()), Some("one"));
        apply(&mut records, [named("a/b/c", "own"), report("ab", Blocked)]);
        assert_eq!(records.app(records.top().unwrap()), Some("root"));
    }

    #[test]
    fn a_prompt_ends_what_was_going_on_but_not_what_was_finished() {
        let mut records = Records::default();
        let all = [
            ("a", Idle),
            ("b", Working),
            ("c", Blocked),
            ("d", Done),
            ("e", Error),
        ];
        apply(&mut records, all.map(|(id, state)| report(id, state)));
        records.program_ended();
        assert_eq!(records.list.len(), 2);
        assert_eq!(top(&records), ("e", Error));
        records.reset();
        assert!(records.top().is_none());
    }

    #[test]
    fn looking_turns_results_into_rest() {
        let mut records = Records::default();
        let done = Report {
            app: Some("codex".into()),
            message: Some("All green".into()),
            ..report("", Done)
        };
        apply(
            &mut records,
            [done, report("a", Done), report("b", Blocked)],
        );
        assert!(records.has_unseen());
        records.seen();
        assert!(!records.has_unseen());
        assert_eq!(top(&records), ("b", Blocked));
        assert!(!records.is_news(records.top().unwrap()));
        apply(
            &mut records,
            [Report {
                id: "b".into(),
                ..Default::default()
            }],
        );
        let rest = records.top().unwrap();
        assert_eq!(
            (rest.state, &rest.message, records.list.len()),
            (Idle, &None, 1)
        );
        assert_eq!(records.app(rest), Some("codex"));
    }

    #[test]
    fn a_question_is_seen_once_and_the_next_one_is_new() {
        let mut records = Records::default();
        let ask = |text: &str| Report {
            message: Some(text.into()),
            ..report("", Blocked)
        };
        records.apply(ask("Run it?"), at(1), Audience::Away);
        records.top_mut().unwrap().told = true;
        // It says it better; that is no reason for another alert.
        records.apply(ask("Run cargo test?"), at(2), Audience::Away);
        let top = records.top().unwrap();
        assert!(top.told && !top.seen && top.began == at(1));
        records.seen();
        records.apply(ask("Run cargo test?"), at(3), Audience::Away);
        assert!(records.top().unwrap().seen);
        records.apply(ask("Delete everything?"), at(4), Audience::Away);
        let top = records.top().unwrap();
        assert!(!top.told && !top.seen && top.began == at(4));
        // Nothing is new to who is looking.
        records.apply(ask("And now?"), at(5), Audience::Looking);
        assert!(!records.has_unseen());
    }

    #[test]
    fn work_keeps_its_start_when_its_text_changes() {
        let mut records = Records::default();
        for second in 1..5 {
            let work = Report {
                message: Some(format!("File {second}")),
                ..report("", Working)
            };
            records.apply(work, at(second), Audience::Away);
        }
        assert_eq!(records.top().unwrap().began, at(1));
    }

    #[test]
    fn a_program_with_endless_workers_fills_no_memory() {
        let mut records = Records::default();
        apply(
            &mut records,
            (0..1000).map(|n| report(&format!("w{n}"), Working)),
        );
        assert_eq!(records.list.len(), MAX_RECORDS);
        // The ones that said something last are there.
        apply(
            &mut records,
            [report("w936", Blocked), report("new", Working)],
        );
        assert_eq!(records.list.len(), MAX_RECORDS);
        assert_eq!(top(&records), ("w936", Blocked));
        assert!(!records.list.iter().any(|record| record.id == "w937"));
    }

    #[test]
    fn a_progress_bar_counts_until_a_program_uses_the_protocol() {
        let mut records = Records::default();
        records.progress(true, Some(40), at(1));
        let top = records.top().unwrap();
        assert_eq!(
            (top.state, top.progress, top.began),
            (Working, Some(40), at(1))
        );
        records.progress(false, None, at(2));
        assert!(records.top().is_none());
        apply(&mut records, [report("", Blocked)]);
        records.progress(true, None, at(3));
        records.progress(false, None, at(3));
        assert_eq!(records.top().unwrap().state, Blocked);
        // Until the next full reset.
        records.reset();
        records.progress(true, None, at(4));
        assert_eq!(records.top().unwrap().state, Working);
    }
}
