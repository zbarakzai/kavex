use super::*;

#[test]
fn pending_opens_survive_another_owner_or_copy_opening_before_mount() {
    let mine = ("space-1".to_owned(), Some("t1".to_owned()));
    let other = ("space-2".to_owned(), Some("t2".to_owned()));
    open(811, "http://localhost:3001", &mine, OpenSource::Shell, false);
    open(811, "http://localhost:3002", &other, OpenSource::Terminal, true);
    open(813, "http://localhost:3003", &other, OpenSource::Person, true);
    let shell = opening(811).unwrap();
    assert_eq!(shell["owner"], json!(mine));
    assert_eq!(shell["localStartup"], true);
    assert_eq!(shell["byTerminal"], false);
    assert_eq!(opening(813).unwrap()["url"], "http://localhost:3003");
    let pending = opening(811).unwrap();
    assert_eq!(pending["owner"], json!(other));
    assert_eq!(pending["background"], true);
    assert_eq!(pending["byTerminal"], true);
    assert!(opening(811).is_none());
}

#[test]
fn terminal_commands_follow_their_own_open_even_when_another_owner_is_shown() {
    let mine = ("s1".to_owned(), Some("t1".to_owned()));
    let other = ("s2".to_owned(), Some("t2".to_owned()));
    let copy = 814;
    let first = get(copy, "mine").unwrap();
    let second = get(copy, "worker").unwrap();
    let sessions = [first.clone(), second.clone()];
    for session in &sessions {
        session.generation.store(u64::MAX, Relaxed);
        *session.state.lock().unwrap() = json!({"url":"http://localhost:5173"});
    }
    let show = |owner: &Owner| {
        for session in &sessions {
            session.sync_visibility(Some(owner), true, true);
        }
        OWNERS.set([(copy, owner.clone())].into());
    };
    show(&mine);
    activate_session(copy, "mine", true).unwrap();
    let target = |owner: Option<&Owner>, key: Option<&str>| agent_target(&sessions, key, owner).map(|s| &s.key);
    assert_eq!(target(Some(&mine), None), Some(&first.key));
    assert!(target(Some(&other), None).is_none());
    second.open_for(other.clone()).unwrap();
    assert!(second.open_for(mine.clone()).is_err());
    assert!(!second.shown.load(Relaxed));
    assert_eq!(target(None, None), Some(&first.key));
    assert_eq!(target(Some(&other), None), Some(&second.key));
    assert!(target(Some(&mine), Some(&second.key)).is_none());
    assert!(target(Some(&other), Some(&first.key)).is_none());
    assert!(target(None, Some(&second.key)).is_none());
    assert!(target(Some(&("s1".into(), other.1.clone())), None).is_none());
    show(&other);
    assert!(target(None, None).is_none(), "never flash the stale native page");
    activate_session(copy, "worker", true).unwrap();
    assert_eq!(target(None, None), Some(&second.key));
    show(&mine);
    activate_session(copy, "mine", true).unwrap();
    assert_eq!(target(Some(&other), None), Some(&second.key));
    show(&other);
    activate_session(copy, "worker", true).unwrap();
    activate_session(copy, "mine-blank", true).unwrap();
    assert!(target(Some(&other), None).is_none(), "no access to a sibling browser tab");
    activate_session(copy, "worker", true).unwrap();
    second.open_for(other.clone()).unwrap();
    second.sync_visibility(Some(&other), false, false);
    assert_eq!(target(Some(&other), None), Some(&second.key), "switching away from a standalone tab");
    show(&other);
    second.sync_visibility(Some(&other), false, true);
    assert!(target(Some(&other), None).is_none(), "explicitly hiding the panel revokes access");
    for session in all_sessions().into_iter().filter(|s| s.copy == copy) {
        release(&session);
    }
}

#[test]
fn only_the_selected_tab_of_a_shown_copy_is_an_agent_target() {
    let workspace = 812;
    let first = get(workspace, "first").unwrap();
    let second = get(workspace, "second").unwrap();
    let sessions = [first.clone(), second.clone()];
    for session in &sessions {
        session.generation.store(u64::MAX, Relaxed);
        *session.state.lock().unwrap() = json!({"url":"http://localhost:5173"});
    }

    let first_key = activate_session(workspace, "first", true).unwrap();
    assert_eq!(first_key, first.key);
    assert_eq!(agent_target(&sessions, None, None).unwrap().key, first_key);
    assert_eq!(agent_target(&sessions, Some(&first_key), None).unwrap().key, first_key);
    assert!(agent_target(&sessions, Some(&second.key), None).is_none());

    let second_key = activate_session(workspace, "second", true).unwrap();
    assert_eq!(second_key, second.key);
    assert_eq!(agent_target(&sessions, None, None).unwrap().key, second_key);
    assert!(agent_target(&sessions, Some(&first.key), None).is_none());

    for session in &sessions {
        session.update_visibility(false);
    }
    assert!(agent_target(&sessions, None, None).is_none());
    for session in &sessions {
        session.update_visibility(true);
    }
    assert_eq!(agent_target(&sessions, None, None).unwrap().key, second.key);

    release(&second);
    assert!(agent_target(&sessions, None, None).is_none());
    assert!(second.events.1.is_closed());
    assert!(second.frames.1.is_closed());
    assert!(!all_sessions().iter().any(|s| s.key == second.key));
    release(&first);
}
