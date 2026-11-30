//! Help for tests that need a process of their own.

/// Set in the child [`in_own_process`] starts, to the test it runs.
const OWN_PROCESS: &str = "AURA_TEST_OWN_PROCESS";

/// Whether to run the test body here: true in a process that runs only the
/// test `name` (`module_path!()` and the function's name, joined by `::`).
/// Otherwise this runs that test alone in a new process of the same test
/// binary, waits for it, fails when it failed, and returns false.
///
/// For tests that measure the whole process, such as its open files: the
/// tests the harness runs on other threads open and close their own
/// meanwhile, which a count of the process's descriptors would include.
pub fn in_own_process(name: &str) -> bool {
    // Test names leave out the crate.
    let name = name.split_once("::").map_or(name, |(_, rest)| rest);
    if std::env::var(OWN_PROCESS).is_ok_and(|v| v == name) {
        return true;
    }
    let exe = std::env::current_exe().expect("the test binary");
    let out = std::process::Command::new(exe)
        .args([name, "--exact", "--nocapture", "--test-threads=1"])
        .env(OWN_PROCESS, name)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("start the test binary again");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success() && stdout.contains("1 passed"),
        "{name}, run in its own process, failed:\n{stdout}\n{stderr}"
    );
    false
}

/// Write an executable script (a fake CLI) at `path` for a test to run.
///
/// The file is written by a short-lived `sh`, not by this process. A file
/// this process held open for writing would be inherited by any child another
/// test thread forks meanwhile, until that child execs; running the script
/// then fails on Linux with ETXTBSY ("Text file busy"), whether or not this
/// thread has closed its own descriptor.
#[cfg(unix)]
pub fn write_script(path: &std::path::Path, content: &str) {
    use std::io::Write;
    let mut child = std::process::Command::new("/bin/sh")
        .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
        .arg(path)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .expect("start sh to write the script");
    let mut stdin = child.stdin.take().expect("sh's stdin");
    stdin
        .write_all(content.as_bytes())
        .expect("write the script");
    drop(stdin);
    let status = child.wait().expect("wait for sh");
    assert!(
        status.success(),
        "writing {} failed: {status}",
        path.display()
    );
}

/// Threads that keep starting short-lived children (`sleep 0.3`, through
/// [`crate::process::spawn`]) until dropped, at most [`CHILDREN_AT_ONCE`]
/// alive at a time, and reap every one before the drop returns. For stress
/// tests that a socket stays out of child processes: one made in the window
/// before it is marked close-on-exec would end up in a child, and stay
/// there while that child runs. Run such tests on their own (`#[ignore]`d):
/// children starting all the while slow down and disturb other tests.
#[cfg(unix)]
pub struct ChildrenStarting {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

/// The most children [`children_starting`] has alive at once.
#[cfg(unix)]
pub const CHILDREN_AT_ONCE: usize = 64;

/// How long each child of [`children_starting`] runs.
#[cfg(unix)]
pub const CHILD_RUNS: std::time::Duration = std::time::Duration::from_millis(300);

#[cfg(unix)]
pub fn children_starting() -> ChildrenStarting {
    use std::sync::atomic::{AtomicBool, Ordering};
    const THREADS: usize = 4;
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let threads = (0..THREADS)
        .map(|_| {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut children: Vec<std::process::Child> = vec![];
                while !stop.load(Ordering::Relaxed) {
                    children.retain_mut(|c| !matches!(c.try_wait(), Ok(Some(_))));
                    if children.len() >= CHILDREN_AT_ONCE / THREADS {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        continue;
                    }
                    let mut c = std::process::Command::new("/bin/sleep");
                    c.arg(format!("{}", CHILD_RUNS.as_secs_f32()))
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null());
                    match crate::process::spawn(&mut c) {
                        Ok(child) => children.push(child),
                        // Out of processes for now: let some finish.
                        Err(_) => std::thread::sleep(std::time::Duration::from_millis(10)),
                    }
                }
                for mut c in children {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            })
        })
        .collect();
    ChildrenStarting { stop, threads }
}

#[cfg(unix)]
impl Drop for ChildrenStarting {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_test_in_its_own_process_does_not_count_the_files_of_others() {
        // Files open in this process meanwhile, as other tests on other
        // threads hold them; never in the child (they close on exec).
        let others: Vec<std::fs::File> = match std::env::var(OWN_PROCESS) {
            Ok(_) => vec![],
            Err(_) => (0..64)
                .map(|_| std::fs::File::open("/dev/null").unwrap())
                .collect(),
        };
        if !in_own_process(concat!(
            module_path!(),
            "::a_test_in_its_own_process_does_not_count_the_files_of_others"
        )) {
            drop(others);
            return;
        }
        let open = std::fs::read_dir("/dev/fd").unwrap().count();
        assert!(open < 64, "{open} descriptors open");
    }

    #[test]
    #[should_panic(expected = "run in its own process, failed")]
    fn a_failure_in_the_own_process_fails_the_test() {
        if in_own_process(concat!(
            module_path!(),
            "::a_failure_in_the_own_process_fails_the_test"
        )) {
            panic!("as a leak would");
        }
    }
}
