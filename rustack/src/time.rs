//! 时间源。
//!
//! 原生平台直接使用 `std::time::Instant`。`wasm32-unknown-unknown` 没有系统时钟，
//! 由宿主（浏览器或 Node）调用 [`advance_to`] 推进一个单调时钟；TCP 核心只用到
//! `now()` 与 `saturating_duration_since()`，两种实现行为一致。

#[cfg(not(target_arch = "wasm32"))]
pub use std::time::Instant;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn isn_seed() -> u32 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() ^ d.as_secs() as u32)
        .unwrap_or(0x1234_5678)
}

#[cfg(target_arch = "wasm32")]
pub use host_clock::{advance_to, seed, Instant};

#[cfg(target_arch = "wasm32")]
pub(crate) use host_clock::isn_seed;

#[cfg(target_arch = "wasm32")]
mod host_clock {
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use std::time::Duration;

    static NOW_MICROS: AtomicU64 = AtomicU64::new(0);
    static SEED: AtomicU32 = AtomicU32::new(0x1234_5678);

    /// 宿主时钟上的一个时间点（微秒）。
    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
    pub struct Instant(u64);

    impl Instant {
        pub fn now() -> Self {
            Instant(NOW_MICROS.load(Ordering::Relaxed))
        }

        pub fn saturating_duration_since(&self, earlier: Instant) -> Duration {
            Duration::from_micros(self.0.saturating_sub(earlier.0))
        }
    }

    /// 把时钟推进到宿主给出的毫秒数；时钟只增不减。
    pub fn advance_to(millis: f64) {
        let micros = (millis.max(0.0) * 1000.0) as u64;
        NOW_MICROS.fetch_max(micros, Ordering::Relaxed);
    }

    /// 宿主提供的随机数，用作初始序号种子（RFC 6528 要求 ISN 不可预测）。
    pub fn seed(value: u32) {
        SEED.store(value, Ordering::Relaxed);
    }

    pub(crate) fn isn_seed() -> u32 {
        SEED.load(Ordering::Relaxed)
    }
}
