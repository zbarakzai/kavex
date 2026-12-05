//! Local host and process counters for the system monitor mod.
//!
//! Windows' PowerShell + WMI/CIM collector (`Get-CimInstance Win32_PerfRawData_*`)
//! pays ~450 ms of PowerShell startup plus 1.5–10+ s of WMI/Perflib provider load
//! on every poll. Reading `GlobalMemoryStatusEx`, `GetSystemTimes`, and
//! `NtQuerySystemInformation(SystemProcessInformation)` directly takes ~15 ms
//! with no child processes and no WMI cold starts.
//!
//! Other platforms return `Ok(None)` and keep their fast shell collectors.

use serde_json::Value;

#[cfg(not(windows))]
pub fn snapshot() -> Result<Option<Value>, String> {
    Ok(None)
}

#[cfg(windows)]
pub fn snapshot() -> Result<Option<Value>, String> {
    windows::snapshot().map(Some)
}

#[cfg(windows)]
mod windows {
    use serde_json::{Value, json};
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;

    const SYSTEM_PROCESS_INFORMATION_CLASS: u32 = 5;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    const ALL_PROCESSOR_GROUPS: u16 = 0xFFFF;
    const WINDOWS_TO_UNIX_100NS: u64 = 116_444_736_000_000_000;
    const INITIAL_U64S: usize = 256 * 1024; // 2 MiB, 8-byte aligned
    const MAX_U64S: usize = 16 * 1024 * 1024; // 128 MiB cap

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    impl FileTime {
        fn ticks(self) -> u64 {
            ((self.high as u64) << 32) | (self.low as u64)
        }
    }

    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    /// Prefix of Windows' `SYSTEM_PROCESS_INFORMATION` through `WorkingSetSize`.
    #[repr(C)]
    struct SystemProcessInformation {
        next_entry_offset: u32,
        number_of_threads: u32,
        working_set_private_size: i64,
        hard_fault_count: u32,
        number_of_threads_high_watermark: u32,
        cycle_time: u64,
        create_time: i64,
        user_time: i64,
        kernel_time: i64,
        image_name: UnicodeString,
        base_priority: i32,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
        handle_count: u32,
        session_id: u32,
        unique_process_key: usize,
        peak_virtual_size: usize,
        virtual_size: usize,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
    }

    #[link(name = "kernel32", kind = "raw-dylib")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
        fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
        fn GetActiveProcessorCount(group_number: u16) -> u32;
    }

    #[link(name = "ntdll", kind = "raw-dylib")]
    unsafe extern "system" {
        fn NtQuerySystemInformation(class: u32, info: *mut c_void, len: u32, returned: *mut u32) -> i32;
    }

    fn epoch() -> Instant {
        static EPOCH: OnceLock<Instant> = OnceLock::new();
        *EPOCH.get_or_init(Instant::now)
    }

    fn logical_cores() -> u64 {
        let count = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
        if count > 0 {
            u64::from(count)
        } else {
            std::thread::available_parallelism().map(|n| n.get() as u64).unwrap_or(1)
        }
    }

    fn read_memory() -> Result<(u64, u64), String> {
        let mut status = MemoryStatusEx {
            length: size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
            return Err("GlobalMemoryStatusEx failed".into());
        }
        Ok((status.total_phys, status.avail_phys.min(status.total_phys)))
    }

    fn read_system_cpu() -> Result<(u64, u64), String> {
        let (mut idle, mut kernel, mut user) = (FileTime::default(), FileTime::default(), FileTime::default());
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return Err("GetSystemTimes failed".into());
        }
        // GetSystemTimes reports kernel time inclusive of idle time.
        let total = kernel.ticks().saturating_add(user.ticks());
        let busy = total.saturating_sub(idle.ticks());
        Ok((total, busy))
    }

    fn read_processes() -> Result<Vec<Value>, String> {
        static PROC_BUF: Mutex<Vec<u64>> = Mutex::new(Vec::new());
        let mut words = PROC_BUF.lock().unwrap_or_else(|e| e.into_inner());
        if words.len() < INITIAL_U64S {
            words.resize(INITIAL_U64S, 0);
        }
        let mut returned = 0u32;
        loop {
            let byte_len = words.len() * size_of::<u64>();
            let Ok(len_u32) = u32::try_from(byte_len) else {
                return Err("process table buffer overflow".into());
            };
            let status = unsafe {
                NtQuerySystemInformation(
                    SYSTEM_PROCESS_INFORMATION_CLASS,
                    words.as_mut_ptr().cast(),
                    len_u32,
                    &mut returned,
                )
            };
            if status >= 0 {
                break;
            }
            if status != STATUS_INFO_LENGTH_MISMATCH {
                return Err(format!("NtQuerySystemInformation failed: 0x{:08X}", status as u32));
            }
            let needed_words = (returned as usize).div_ceil(size_of::<u64>());
            let next_len = (words.len() * 2).max(needed_words.saturating_add(4096));
            if next_len > MAX_U64S {
                return Err("process table exceeded buffer limit".into());
            }
            words.resize(next_len, 0);
        }

        let byte_len = if returned > 0 {
            (returned as usize).min(words.len() * size_of::<u64>())
        } else {
            words.len() * size_of::<u64>()
        };
        let base = words.as_ptr().cast::<u8>();
        let entry_size = size_of::<SystemProcessInformation>();
        let mut processes = Vec::with_capacity(512);
        let mut offset = 0usize;

        while offset.checked_add(entry_size).is_some_and(|end| end <= byte_len) {
            let entry = unsafe { std::ptr::read_unaligned(base.add(offset).cast::<SystemProcessInformation>()) };
            let pid = entry.unique_process_id as u64;
            if pid > 0 {
                let parent = entry.inherited_from_unique_process_id as u64;
                let start = (entry.create_time.max(0) as u64).saturating_sub(WINDOWS_TO_UNIX_100NS) / 10;
                let cpu = (entry.kernel_time.max(0) as u64).saturating_add(entry.user_time.max(0) as u64);
                let memory = entry.working_set_size as u64;
                processes.push(json!({
                    "pid": pid,
                    "parent": parent,
                    "start": start,
                    "cpu": cpu,
                    "memory": memory,
                }));
            }
            if entry.next_entry_offset == 0 {
                break;
            }
            let Some(next) = offset.checked_add(entry.next_entry_offset as usize) else {
                break;
            };
            if next <= offset {
                break;
            }
            offset = next;
        }
        Ok(processes)
    }

    pub fn snapshot() -> Result<Value, String> {
        let cores = logical_cores();
        let (total_mem, avail_mem) = read_memory()?;
        let (cpu_total, cpu_busy) = read_system_cpu()?;
        let elapsed_100ns = (Instant::now().saturating_duration_since(epoch()).as_nanos() / 100) as u64;
        let processes = read_processes()?;
        Ok(json!({
            "appPid": std::process::id(),
            "cores": cores,
            "capacity": elapsed_100ns.saturating_mul(cores),
            "cpu": { "total": cpu_total, "busy": cpu_busy },
            "memory": if total_mem > 0 { json!({ "total": total_mem, "available": avail_mem }) } else { Value::Null },
            "processes": processes,
        }))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[cfg(target_pointer_width = "64")]
        #[test]
        fn system_process_information_offsets_match_windows_x64_abi() {
            use std::mem::offset_of;
            assert_eq!(offset_of!(SystemProcessInformation, create_time), 32);
            assert_eq!(offset_of!(SystemProcessInformation, user_time), 40);
            assert_eq!(offset_of!(SystemProcessInformation, kernel_time), 48);
            assert_eq!(offset_of!(SystemProcessInformation, image_name), 56);
            assert_eq!(offset_of!(SystemProcessInformation, unique_process_id), 80);
            assert_eq!(offset_of!(SystemProcessInformation, inherited_from_unique_process_id), 88);
            assert_eq!(offset_of!(SystemProcessInformation, handle_count), 96);
            assert_eq!(offset_of!(SystemProcessInformation, page_fault_count), 128);
            assert_eq!(offset_of!(SystemProcessInformation, working_set_size), 144);
        }

        #[test]
        fn snapshot_returns_live_host_and_current_process_quickly() {
            let t0 = Instant::now();
            let first = snapshot().expect("first Windows snapshot");
            let first_ms = t0.elapsed().as_millis();
            std::thread::sleep(std::time::Duration::from_millis(80));
            let t1 = Instant::now();
            let second = snapshot().expect("second Windows snapshot");
            let second_ms = t1.elapsed().as_millis();

            assert!(first_ms < 500, "first snapshot took {first_ms} ms");
            assert!(second_ms < 500, "second snapshot took {second_ms} ms");

            let pid = u64::from(std::process::id());
            assert_eq!(first["appPid"].as_u64(), Some(pid));
            assert_eq!(second["appPid"].as_u64(), Some(pid));
            assert!(second["cores"].as_u64().unwrap_or(0) > 0);
            assert!(second["capacity"].as_u64().unwrap() > first["capacity"].as_u64().unwrap());

            let total = second["memory"]["total"].as_u64().unwrap();
            let available = second["memory"]["available"].as_u64().unwrap();
            assert!(total > 0 && available <= total);

            let cpu_t0 = first["cpu"]["total"].as_u64().unwrap();
            let cpu_t1 = second["cpu"]["total"].as_u64().unwrap();
            let cpu_b0 = first["cpu"]["busy"].as_u64().unwrap();
            let cpu_b1 = second["cpu"]["busy"].as_u64().unwrap();
            assert!(cpu_t1 > cpu_t0, "cpu total did not advance: {cpu_t0} -> {cpu_t1}");
            assert!(cpu_b1 >= cpu_b0 && cpu_b1 <= cpu_t1);

            let find_self = |snap: &Value| {
                snap["processes"].as_array().unwrap().iter().find(|p| p["pid"].as_u64() == Some(pid)).cloned()
            };
            let me0 = find_self(&first).expect("current process in first snapshot");
            let me1 = find_self(&second).expect("current process in second snapshot");
            assert_eq!(me0["start"], me1["start"]);
            assert!(me1["memory"].as_u64().unwrap() > 0);
            assert!(me1["cpu"].as_u64().unwrap() >= me0["cpu"].as_u64().unwrap());
        }
    }
}

#[cfg(all(test, not(windows)))]
mod tests {
    #[test]
    fn non_windows_uses_shell_collectors() {
        assert_eq!(super::snapshot().unwrap(), None);
    }
}
