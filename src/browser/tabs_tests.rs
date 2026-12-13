use super::*;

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
    assert_eq!(agent_target(&sessions, None).unwrap().key, first_key);
    assert_eq!(agent_target(&sessions, Some(&first_key)).unwrap().key, first_key);
    assert!(agent_target(&sessions, Some(&second.key)).is_none());

    let second_key = activate_session(workspace, "second", true).unwrap();
    assert_eq!(second_key, second.key);
    assert_eq!(agent_target(&sessions, None).unwrap().key, second_key);
    assert!(agent_target(&sessions, Some(&first.key)).is_none());

    for session in &sessions {
        session.update_visibility(false);
    }
    assert!(agent_target(&sessions, None).is_none());
    for session in &sessions {
        session.update_visibility(true);
    }
    assert_eq!(agent_target(&sessions, None).unwrap().key, second.key);

    release(&second);
    assert!(agent_target(&sessions, None).is_none());
    assert!(second.events.1.is_closed());
    assert!(second.frames.1.is_closed());
    assert!(!all_sessions().iter().any(|s| s.key == second.key));
    release(&first);
}
